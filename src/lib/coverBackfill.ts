// 封面补齐：为「有收听记录但没有封面」的老条目重新搜一次图。
//
// 为什么需要联网补：`PlayStatsEntry.cover` 是后加的字段，早期记录里没有它；
// 那些歌早就滑出队列/收藏/歌单了，本地无从取得封面。只能拿「歌名 + 歌手」重搜，
// 取同名曲的专辑图——**图上不一定与原条目同源**（原条目可能来自腾讯/酷狗），
// 但同一首歌的专辑封面在各平台是一致的，视觉上可接受。
//
// 三条纪律：
//  1. **串行**，不并发。统计页可能一屏几十条缺口，并发会把搜索接口打出限流；
//     串行每条几百毫秒，用户看不到（后台补，补到一条页面上就多一张图）。
//  2. **失败不标记 miss**：网络/上游错误是暂时的，下次打开还要再试；
//     只有「搜到了但没有匹配曲目」才标记，否则一次断网会把整页封面永久判死。
//  3. **绝不覆盖已有封面**（由 `setCovers` 保证），重搜结果只填空白。
import { normalizeTitle } from '../hooks/player/types'
import type { Song } from '../hooks/player/types'
import { searchSongs } from './musicApi'
import { listMissingCovers, markCoverMisses, setCovers } from './playStats'

/** 去掉空格与常见分隔符，用于歌手名比对（「周杰伦/费玉清」vs「周杰伦, 费玉清」） */
function foldArtist(s: string): string {
  return s.toLowerCase().replace(/[\s,，、&/·]+/g, '')
}

/**
 * 原始曲名是否带「版本后缀」：括号注释或破折号后的部分。
 *
 * `normalizeTitle` 会把这些后缀抹掉（去重时需要），于是「我不难过」与
 * 「我不难过 (Live)」在归一化后完全相等——但两者的专辑图常常不同。
 * 这里对原始串单独判一次，用来在同样「同名」的候选里优先选无后缀的那条。
 */
function isVariant(raw: string): boolean {
  return /[（(【[]|[-—~～]/.test(raw)
}

/**
 * 从搜索结果里挑最像原曲的一条的封面。
 *
 * 前提：**归一化曲名必须完全相等**（`normalizeTitle` 已抹掉 Live/伴奏/feat.
 * 等括号后缀与破折号后的版本名），否则直接跳过——不做「取首条」，
 * 搜索接口对冷门曲会返回一堆翻唱，首条经常不是原曲。
 *
 * 在同名候选里打分取最高，而不是遇到第一条就返回。权重这样定：
 *  - 歌手归一化后能互相包含：**+8**（身份最强信号）
 *  - 原始曲名与目标完全相同：**+4**（排除 `xxx (Live)` 这类变体）
 *  - 原始曲名不含版本后缀：**+2**（同上，宽松一档）
 *
 * 实测教训：只按「同名 + 歌手」遇到第一条就返回，会拿到列表里排在前面的
 * `我不难过 (Live)`，封面是现场版专辑图；加权后才会选中录音室版。
 */
function pickCover(hits: Song[], name: string, artist: string): string | undefined {
  const want = normalizeTitle(name)
  if (!want) return undefined
  const wantArtist = foldArtist(artist)
  const wantRaw = name.trim().toLowerCase()
  let best: { score: number; cover: string } | null = null
  for (const h of hits) {
    if (!h.cover) continue
    if (normalizeTitle(h.name) !== want) continue
    let score = 0
    const a = foldArtist(h.artists ?? '')
    if (wantArtist && a && (a.includes(wantArtist) || wantArtist.includes(a))) score += 8
    if (h.name.trim().toLowerCase() === wantRaw) score += 4
    if (!isVariant(h.name)) score += 2
    if (!best || score > best.score) best = { score, cover: h.cover }
  }
  return best?.cover
}

/**
 * 同一时刻只跑一轮，且**并发调用共享同一个 Promise**。
 *
 * 为什么不是「有在跑就直接返回 0」：React 严格模式下 effect 会跑两次，
 * 第二次若直接返回 0，它的调用方就永远等不到「补完了」这个信号，
 * 末尾那次显式刷新不会发生（封面只能靠 5 秒的定时器慢慢出现）。
 * 共享 Promise 则两次调用都拿到真实的补全条数。
 */
let inflight: Promise<number> | null = null

async function runBackfill(limit: number): Promise<number> {
  const gaps = listMissingCovers(limit)
  // 补齐成功的结果先攒着，整轮结束再**一次性**写盘（见 playStats.setCovers）：
  // 逐条 setCover 会把整份存档重复反序列化/序列化 limit 遍。
  const found: Array<{ key: string; cover: string }> = []
  // 「搜到了但没有同名曲」的标记同样攒批写，避免每条一次全量读写
  const misses: string[] = []
  for (const g of gaps) {
    const keyword = `${g.name} ${g.artist}`.trim()
    if (!keyword) {
      misses.push(g.key)
      continue
    }
    try {
      const hits = await searchSongs(keyword)
      const cover = pickCover(hits, g.name, g.artist)
      if (cover) found.push({ key: g.key, cover })
      else {
        // 搜到了但没有同名曲：这首歌大概已下架，标记后不再重试
        misses.push(g.key)
      }
    } catch {
      // 网络/上游异常：不标记，留给下次
    }
  }
  // 先落地成功的封面再打 miss 标记：markCoverMisses 写的是另一份存档
  // （guaq.stats.coverMiss），与 setCovers 是两个 key，互不覆盖；顺序只影响
  // 「中途崩了」时哪一份先丢，先写封面价值更高（用户能立刻看到图）。
  const filled = setCovers(found)
  markCoverMisses(misses)
  return filled
}

/**
 * 补全缺失封面。返回本次成功补上的条数（0 表示没有缺口或全部失败）。
 *
 * @param limit 单轮最多处理多少条。默认 24：一次打开统计页补两屏的量，
 *              剩下的下次打开继续——不需要让用户干等，也不会一次性打爆接口。
 */
export function backfillCovers(limit = 24): Promise<number> {
  if (!inflight) {
    inflight = runBackfill(limit).finally(() => {
      inflight = null
    })
  }
  return inflight
}
