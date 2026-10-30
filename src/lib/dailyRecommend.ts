// 每日推荐的编排层（唯一做 IO 的地方）。
//
// 一次生成 = 读统计 → 算画像/曲风占比 → 三通道召回 → 重排 → 落当日缓存。
// 之后**当天**再打开只读缓存，零网络请求；跨零点或点「换一批」才重建。
//
// 为什么一定要缓存：召回要打 6 个榜 + 最多 5 次搜索，而日推的语义是
// 「今天的这一批」。若不缓存，每次进页面都重算，用户会看到列表随机跳动，
// 而且上游请求量直接翻几倍。
import { searchSongs } from './musicApi'
import type { Song } from '../hooks/player/types'
import { localDayKey, splitArtists, statsWindow } from './playStats'
import type { PlayStatsEntry } from './playStats'
import {
  ARTIST_SEEDS,
  buildExclusion,
  buildTasteProfile,
  computeGenreAffinity,
  DAILY_TOTAL,
  hashString,
  mulberry32,
  rankCandidates,
  topGenres,
} from './recommend'
import type { Candidate, GenreAffinity, WeightedArtist } from './recommend'
import { fetchExploreLists, fetchGenreLists } from './toplistCache'
import type { CachedList } from './toplistCache'

const LS_DAILY = 'guaq.daily.v1'
const LS_SALT = 'guaq.daily.salt'

/** 画像摘要（随快照一起存，界面直接展示「凭什么推这些」） */
export interface DailyProfileBrief {
  artists: Array<Pick<WeightedArtist, 'name' | 'weight'>>
  genres: Array<Pick<GenreAffinity, 'label' | 'hits' | 'aff'>>
  zhRatio: number
  songCount: number
  favoriteCount: number
}

export interface DailySnapshot {
  /** 生成本批次的日期（本地时区 YYYY-MM-DD） */
  day: string
  /** 「换一批」计数，同一天内递增；参与随机种子 */
  salt: number
  builtAt: number
  /** personalized = 有历史/收藏；cold = 完全冷启动（纯榜单） */
  origin: 'personalized' | 'cold'
  songs: Song[]
  /** 落在探索位上的曲目 key（界面打「探索」标） */
  exploreKeys: string[]
  profile: DailyProfileBrief
  /** 各通道实际召回到的候选数，排查「为什么今天难听」用 */
  recall: { artist: number; genre: number; explore: number; excluded: number }
}

interface SaltStore {
  day: string
  n: number
}

function readSalt(day: string): number {
  try {
    const raw = localStorage.getItem(LS_SALT)
    if (!raw) return 0
    const p = JSON.parse(raw) as Partial<SaltStore>
    // 跨天自动归零：新的一天应该从「第一批」开始，而不是接着昨天的计数递增
    return p && p.day === day && typeof p.n === 'number' && p.n >= 0 ? p.n : 0
  } catch {
    return 0
  }
}

function writeSalt(day: string, n: number): void {
  try {
    localStorage.setItem(LS_SALT, JSON.stringify({ day, n } satisfies SaltStore))
  } catch {
    /* ignore */
  }
}

function readCache(): DailySnapshot | null {
  try {
    const raw = localStorage.getItem(LS_DAILY)
    if (!raw) return null
    const p = JSON.parse(raw) as Partial<DailySnapshot>
    if (!p || typeof p.day !== 'string' || !Array.isArray(p.songs)) return null
    if (p.songs.length === 0) return null
    return {
      day: p.day,
      salt: typeof p.salt === 'number' ? p.salt : 0,
      builtAt: typeof p.builtAt === 'number' ? p.builtAt : 0,
      origin: p.origin === 'cold' ? 'cold' : 'personalized',
      songs: p.songs,
      exploreKeys: Array.isArray(p.exploreKeys) ? p.exploreKeys : [],
      profile: p.profile ?? { artists: [], genres: [], zhRatio: 0, songCount: 0, favoriteCount: 0 },
      recall: p.recall ?? { artist: 0, genre: 0, explore: 0, excluded: 0 },
    }
  } catch {
    return null
  }
}

function writeCache(snap: DailySnapshot): void {
  try {
    localStorage.setItem(LS_DAILY, JSON.stringify(snap))
  } catch {
    // 配额问题：日推缓存可重建，丢掉不影响功能，下次进页面重算即可
    try {
      localStorage.removeItem(LS_DAILY)
    } catch {
      /* ignore */
    }
  }
}

/** 歌手名是否匹配（容忍「G.E.M.邓紫棋」与「邓紫棋」这类长短写法差异） */
function artistMatches(songArtists: string, seed: string): boolean {
  const names = splitArtists(songArtists || '')
  const s = seed.replace(/\s+/g, '')
  return names.some((n) => {
    const m = n.replace(/\s+/g, '')
    return m === s || m.includes(s) || s.includes(m)
  })
}

/** 榜单曲目 → 候选（带上来源标记，供重排区分探索位） */
function fromList(list: CachedList | undefined, from: Candidate['from']): Candidate[] {
  if (!list) return []
  return list.songs.map((song) => ({ song, from }))
}

/**
 * 召回：歌手通道（主）+ 曲风通道（辅）+ 探索通道（20%）。
 *
 * 曲风通道**不额外发请求**：算曲风占比时已经把 4 个曲风榜的曲目拉到本地，
 * 这里直接复用同一份数据当候选池。一份数据两用，请求预算省掉一半。
 */
async function recall(
  profile: ReturnType<typeof buildTasteProfile>,
  history: PlayStatsEntry[],
): Promise<{ candidates: Candidate[]; genres: GenreAffinity[]; recall: DailySnapshot['recall'] }> {
  // 曲风榜与探索榜**并行**拉：两者互不依赖，串行会让超时风险叠加
  // （原本「4 个曲风榜 → 再 2 个探索榜」，上游慢时最坏是两倍等待）。
  const [genreLists, exploreLists] = await Promise.all([fetchGenreLists(), fetchExploreLists()])

  const affinity = computeGenreAffinity(
    history,
    genreLists.map((l) => ({ id: l.id, label: l.label, songs: l.songs })),
    profile.zhRatio,
  )
  const picked = topGenres(affinity)

  const candidates: Candidate[] = []
  const recallStat = { artist: 0, genre: 0, explore: 0, excluded: 0 }

  if (!profile.coldStart) {
    // ── 歌手通道：top N 各一次搜索 ──
    const seeds = profile.artists.slice(0, ARTIST_SEEDS)
    const settled = await Promise.allSettled(seeds.map((a) => searchSongs(a.name)))
    settled.forEach((r, i) => {
      if (r.status !== 'fulfilled') return
      const seedName = seeds[i].name
      for (const song of r.value) {
        // 搜索是按相关度混排的，可能夹带别人的歌：只收真正属于该歌手的
        if (!artistMatches(song.artists, seedName)) continue
        candidates.push({ song, from: 'artist' })
        recallStat.artist++
      }
    })

    // ── 曲风通道：复用已拉取的曲风榜曲目 ──
    for (const g of picked) {
      const list = genreLists.find((l) => l.id === g.id)
      const items = fromList(list, 'genre')
      candidates.push(...items)
      recallStat.genre += items.length
    }
  }

  // ── 探索通道：榜单曲目，刻意**不按画像过滤** ──
  // 用画像筛探索曲会让「探索」退化成「再听一遍熟悉的歌手」，
  // 榜单的价值正是提供画像之外的外部信号（当下在流行什么）。
  for (const l of exploreLists) {
    const items = fromList(l, 'explore')
    candidates.push(...items)
    recallStat.explore += items.length
  }

  return { candidates, genres: affinity, recall: recallStat }
}

/**
 * 取今日推荐。
 *
 * @param favorites 收藏列表（收藏是独立于统计的正向信号，由调用方从 playerState 传入——
 *                  本模块不读 React 状态，保持 lib 层可独立测试）
 * @param force     true = 「换一批」：当天内递增 salt，重新召回
 */
export async function getDailyRecommend(
  favorites: Song[] = [],
  force = false,
): Promise<DailySnapshot> {
  const day = localDayKey()
  let salt = readSalt(day)

  if (force) {
    salt += 1
    writeSalt(day, salt)
  } else {
    const cached = readCache()
    if (cached && cached.day === day && cached.salt === salt) {
      console.debug(`[dbg] 日推命中当日缓存：${cached.songs.length} 首（${cached.origin}）`)
      return cached
    }
  }

  const rand = mulberry32(hashString(`${day}#${salt}#guaq-daily`))
  const win = statsWindow(7)
  const profile = buildTasteProfile(win, favorites)
  const excluded = buildExclusion(win.recent)
  // 入口日志：出问题时能一眼看出「卡在召回」还是「压根没进来」
  console.debug(
    `[dbg] 日推开始生成 ${day}#${salt}：历史 ${win.total.length} 首 / 近 7 天 ${win.recent.length} 首，歌手画像 ${profile.artists.length} 位${profile.coldStart ? '（冷启动）' : ''}`,
  )

  const { candidates, genres, recall: recallStat } = await recall(profile, win.total)
  recallStat.excluded = excluded.size

  const ranked = rankCandidates(candidates, excluded, {
    total: DAILY_TOTAL,
    rand,
    // 冷启动没有个性化池，全部候选都在 explore 通道里——
    // 此时把「探索位」关掉（exploreCount: 0），否则界面会把整批都标成探索
    exploreCount: profile.coldStart ? 0 : Math.round(DAILY_TOTAL * 0.2),
  })

  if (ranked.length === 0) {
    // 区分「没网」与「有网但确实没得推」：两者该给的提示完全不同。
    // 榜单与歌手搜索全空 = 上游一个都没通，属于网络/接口问题。
    const offline = recallStat.explore === 0 && recallStat.artist === 0 && recallStat.genre === 0
    throw new Error(offline ? 'daily-network' : 'daily-empty')
  }

  const snap: DailySnapshot = {
    day,
    salt,
    builtAt: Date.now(),
    origin: profile.coldStart ? 'cold' : 'personalized',
    songs: ranked.map((r) => r.song),
    // 冷启动时整批都来自榜单，「探索」标会被贴满 20 行 → 标签失去区分意义，直接不打。
    exploreKeys: profile.coldStart
      ? []
      : ranked
          .filter((r) => r.from === 'explore')
          .map((r) => `${r.song.source ?? 'netease'}:${r.song.id}`),
    profile: {
      artists: profile.artists.slice(0, 6).map((a) => ({ name: a.name, weight: a.weight })),
      genres: genres
        .filter((g) => g.hits > 0)
        .sort((a, b) => b.aff - a.aff)
        .slice(0, 4)
        .map((g) => ({ label: g.label, hits: g.hits, aff: g.aff })),
      zhRatio: profile.zhRatio,
      songCount: profile.songCount,
      favoriteCount: profile.favoriteCount,
    },
    recall: recallStat,
  }

  writeCache(snap)
  console.debug(
    `[dbg] 日推已生成 ${snap.day}#${salt}：候选 歌手${recallStat.artist}/曲风${recallStat.genre}/探索${recallStat.explore}，排除 ${recallStat.excluded}，出 ${snap.songs.length} 首`,
  )
  return snap
}

/** 判断某首歌是否落在探索位（界面打标用） */
export function isExploreSong(snap: DailySnapshot, song: Song): boolean {
  return snap.exploreKeys.includes(`${song.source ?? 'netease'}:${song.id}`)
}
