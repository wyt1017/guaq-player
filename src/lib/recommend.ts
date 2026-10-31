// 每日推荐的口味画像 + 候选重排（纯函数层，零 IO、零 React）。
//
// 设计前提：本地**没有任何曲风标签**（网易云搜索结果只有 name/artist/album/duration/cover），
// 所以「曲风」不能靠猜歌名，而用一条可验证的推断链：
//
//   曲风占比 = 你的历史曲目 ∩ 各个曲风榜 的命中率
//
// 即「你听过的歌里有多大比例落进电音榜 / 古典榜 / 说唱榜 / 欧美榜」，命中率就是该曲风的
// 亲和度。这条链的好处是每个数字都能回溯到具体曲目（调试时可逐条核对），坏处是对
// 「榜单外的冷门歌」无感知——历史几乎全是榜单外曲目时亲和度全为 0，此时由调用方
// 降级为「纯歌手通道」，而不是硬凑一个假曲风。
//
// 本文件只做纯计算：调用方负责把 playStats 的口径数据与榜单曲目喂进来。
import { keyOf, normalizeTitle } from '../hooks/player/types'
import type { Song } from '../hooks/player/types'
import { splitArtists } from './playStats'
import type { PlayStatsEntry } from './playStats'

// ── 可调参数（集中在此，便于一次性调参）────────────────────────────

/** 每日推荐总曲数 */
export const DAILY_TOTAL = 20

/**
 * 来源配额：**这才是「不像只推听过的歌手」的关键**。
 *
 * 旧实现是「top5 歌手各搜一批、每人最多 3 首」，结果必然是 3 首李荣浩 + 3 首霍尊 +
 * 3 首邓紫棋——全是你已经听过的歌手。现在把「熟悉」压到 2 首，主体交给
 * `similar`（相似歌曲接口召回的同风格**其他歌手**）。
 *
 * 合计必须等于 DAILY_TOTAL（`buildSlotPlan` 会按比例铺到具体位置上）。
 */
export const DAILY_QUOTA = { familiar: 2, similar: 10, genre: 4, explore: 4 } as const
export type CandidateSource = keyof typeof DAILY_QUOTA

/** 单歌手在整张日推里的最大占位数（2 = 最多「同一歌手两首」，不会出现三连） */
export const MAX_PER_ARTIST = 2
/** 同歌手最小间隔（中间至少隔几首） */
export const MIN_ARTIST_GAP = 2
/**
 * 相似通道的种子曲数量：上游每个种子固定只给 5 首，取 5 个才够铺 10 个相似位。
 *
 * 注意「取」的方式不是确定性 top-N：见 `pickSeeds`——种子还要参与「换一批」轮换，
 * 否则每批的相似候选池恒定不变，洗牌只能换顺序。
 */
export const SEED_SONGS = 5
/** 种子候选池：真正下发请求前，从加权 top 这么多首里按 salt 抽 SEED_SONGS 个 */
export const SEED_POOL = 10
/** 熟悉通道取 N 名歌手（每名 1 次搜索请求，且每人最多出 1 首） */
export const ARTIST_SEEDS = 2
/** 熟悉歌手候选池：从画像 top 这么多位里按 salt 抽 ARTIST_SEEDS 位 */
export const FAMILIAR_POOL = 6
/** 曲风通道最多取前 N 个高亲和度曲风榜 */
export const GENRE_SEEDS = 2
/** 完播判定阈值：本次收听段累计秒数 ≥ 时长 × 该比例即算「听完过」 */
export const COMPLETE_RATIO = 0.8
/**
 * 「熟悉」位的落点：靠前但不打头。
 * 第 1 首仍是相似歌（先给新东西），第 2 首给熟悉的，形成「新的—熟悉的」交替感；
 * 若首位就是听过的歌，用户第一印象仍是「又是这些」。
 */
export const FAMILIAR_SLOTS = [1, 7, 13]

// ── 基础工具 ─────────────────────────────────────────────────────

/** 时间窗口内「是否完整听过」：无 duration 的旧存档不参与判定（宁可漏判，绝不误判） */
export function isCompleted(e: Pick<PlayStatsEntry, 'seconds' | 'duration'>): boolean {
  const d = e.duration
  if (!d || !Number.isFinite(d) || d <= 0) return false
  return e.seconds >= d * COMPLETE_RATIO
}

/**
 * 曲名 + 歌手集合 的归一化键。
 *
 * 为什么不用 `keyOf`：统计里的 key 是「平台:id」，而候选来自网易云搜索。
 * 同一首歌在 QQ 源听过、网易源再推一遍时 key 不同，只按 key 排除会漏。
 * 与 `SongRow`/`SearchPage` 的去重口径保持一致：曲名走 normalizeTitle，
 * 歌手拆开、去空白、排序后拼接（消除「李玟,周杰伦」与「周杰伦,李玟」的差异）。
 */
export function titleArtistKey(name: string, artists: string): string {
  const t = normalizeTitle(name || '')
  const a = splitArtists(artists || '')
    .map((x) => x.replace(/\s+/g, '').toLowerCase())
    .sort()
    .join(',')
  return `${t}\u0000${a}`
}

/** 主歌手（打散时用第一个名字判定「同一个歌手」） */
export function primaryArtist(artists: string): string {
  return splitArtists(artists || '')[0] ?? ''
}

/** 32 位字符串散列（FNV-1a 变体），用于「当天日期 → 随机种子」的稳定映射 */
export function hashString(s: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

/**
 * 可复现的伪随机数发生器（mulberry32）。
 *
 * 必须用「种子 PRNG」而不是 Math.random：日推要求「同一天多次打开结果一致」，
 * 否则用户刷新一次列表就换一批，那就不叫日推了，叫抽奖。
 */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** 用给定随机源做一次 Fisher–Yates 洗牌（不改原数组） */
export function shuffleWith<T>(list: T[], rand: () => number): T[] {
  const out = [...list]
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1))
    ;[out[i], out[j]] = [out[j], out[i]]
  }
  return out
}

// ── 口味画像 ─────────────────────────────────────────────────────

export interface WeightedArtist {
  name: string
  /** 画像权重（完播/次数/收藏/重播的加权和），排序依据 */
  weight: number
  plays: number
  seconds: number
}

export interface TasteProfile {
  /** 按权重降序的歌手 */
  artists: WeightedArtist[]
  /** 历史曲目里「含中文字符」的占比（0~1），用于语种修正 */
  zhRatio: number
  /** 参与画像的曲目数（total 全量） */
  songCount: number
  /** 收藏曲目数（收藏是独立于统计的正向信号） */
  favoriteCount: number
  /** 无任何历史与收藏时为 true → 调用方走冷启动 */
  coldStart: boolean
}

/**
 * 单曲权重。
 *
 * 三个信号各自的角色：
 *   完播（3.0）——最强的「我真的喜欢」，一首歌能听完说明耐受住了副歌；
 *   plays（0.6）——弱信号，防「点开就切」污染；
 *   重播（0.3）——`plays` 超过完播次数说明用户主动回到开头，是单曲循环的特征。
 * 之所以让完播压过次数：循环一首 6 分钟的歌和连点 6 首短歌，前者才是偏爱。
 */
export function entryWeight(e: Pick<PlayStatsEntry, 'plays' | 'seconds' | 'duration'>): number {
  const d = e.duration && e.duration > 0 ? e.duration : 0
  const plays = Number.isFinite(e.plays) ? e.plays : 0
  const seconds = Number.isFinite(e.seconds) ? e.seconds : 0
  const completed = d > 0 ? Math.max(0, Math.floor(seconds / d + 0.2)) : 0
  const restarts = Math.max(0, plays - completed)
  return 3 * completed + 0.6 * plays + 0.3 * restarts
}

/**
 * 从统计窗口 + 收藏构建口味画像。
 *
 * 单个合作曲的权重会按歌手数均分（`周杰伦/费玉清` 各得一半），否则合作曲会把
 * 两个歌手的权重同时顶满，让「最常听」变成「最常合作」。
 */
export function buildTasteProfile(
  stats: { total: PlayStatsEntry[] },
  favorites: Song[] = [],
): TasteProfile {
  const artistMap = new Map<string, WeightedArtist>()
  const addWeight = (rawName: string, w: number, plays: number, seconds: number) => {
    if (!rawName) return
    const cur = artistMap.get(rawName)
    if (cur) {
      cur.weight += w
      cur.plays += plays
      cur.seconds += seconds
    } else {
      artistMap.set(rawName, { name: rawName, weight: w, plays, seconds })
    }
  }

  let zh = 0
  let counted = 0
  for (const e of stats.total) {
    const w = entryWeight(e)
    if (w <= 0) continue
    const names = splitArtists(e.artist || '')
    const share = names.length > 0 ? w / names.length : 0
    for (const n of names) addWeight(n, share, e.plays || 0, e.seconds || 0)
    if (/[\u4e00-\u9fa5]/.test(`${e.name}${e.artist}`)) zh++
    counted++
  }

  // 收藏：固定 +1.5（约等于「听完一首中等长度的歌」），不随收藏数量膨胀。
  for (const f of favorites) {
    const names = splitArtists(f.artists || '')
    const share = names.length > 0 ? 1.5 / names.length : 0
    for (const n of names) addWeight(n, share, 0, 0)
  }

  const artists = [...artistMap.values()].sort((a, b) => b.weight - a.weight)

  return {
    artists,
    zhRatio: counted > 0 ? zh / counted : 0,
    songCount: counted,
    favoriteCount: favorites.length,
    coldStart: artists.length === 0,
  }
}

// ── 曲风占比（榜单 ∩ 历史）──────────────────────────────────────

export interface GenreList {
  id: number
  /** 曲风名（界面展示用），如「说唱」 */
  label: string
  songs: Song[]
}

export interface GenreAffinity {
  id: number
  label: string
  /** 历史曲目命中该榜的条数 */
  hits: number
  /** 原始亲和度 = hits / 历史曲目总数（0~1） */
  aff: number
  /** 经语种修正后的配比（仅用于分配召回配额，不写进界面数字） */
  biased: number
}

/**
 * 曲风占比 = 历史曲目 ∩ 曲风榜 / 历史曲目总数。
 *
 * 用「归一化曲名 + 歌手集合」做匹配而不是 id：历史里的 id 可能来自 QQ/酷狗，
 * 而榜单曲目恒为网易云 id，按 id 比会一条都命中不了。
 *
 * 说明：一个歌手的歌常同时出现在多个榜（周杰伦既在热歌榜也在华语榜），因此
 * 各曲风 affinity 之和可以 > 1，这不是 bug —— 它们是「命中率」而非「概率分布」。
 */
export function computeGenreAffinity(
  history: PlayStatsEntry[],
  lists: GenreList[],
  zhRatio = 0,
): GenreAffinity[] {
  if (history.length === 0 || lists.length === 0) {
    return lists.map((l) => ({ id: l.id, label: l.label, hits: 0, aff: 0, biased: 0 }))
  }
  const total = history.length
  const out: GenreAffinity[] = lists.map((l) => {
    const keys = new Set(l.songs.map((s) => titleArtistKey(s.name, s.artists)))
    let hits = 0
    for (const e of history) {
      if (keys.has(titleArtistKey(e.name, e.artist))) hits++
    }
    return { id: l.id, label: l.label, hits, aff: hits / total, biased: 0 }
  })

  // 语种修正：中文占比高时压低欧美榜配额、抬高中文说唱榜；反之反向。
  // 只在 0/0 的极端情况下不修正（avoid 除以 0 的放大）。
  const zhBias = zhRatio > 0.6 ? 1 : zhRatio < 0.2 ? -1 : 0
  for (const g of out) {
    let k = 1
    if (zhBias > 0 && g.label === '欧美') k = 0.3
    else if (zhBias > 0 && g.label === '说唱') k = 1.2
    else if (zhBias < 0 && g.label === '欧美') k = 1.5
    else if (zhBias < 0 && g.label === '说唱') k = 0.5
    g.biased = g.aff * k
  }
  return out
}

/** 取配比最高的前 n 个曲风（hits 为 0 的直接剔除——没有命中就没有证据） */
export function topGenres(aff: GenreAffinity[], n = GENRE_SEEDS): GenreAffinity[] {
  return aff
    .filter((g) => g.hits > 0)
    .sort((a, b) => b.biased - a.biased || b.aff - a.aff)
    .slice(0, n)
}

// ── 种子曲 ───────────────────────────────────────────────────────

export interface SeedSong {
  /** 网易云 id（相似接口只认它） */
  id: string
  name: string
  artist: string
  weight: number
}

/**
 * 按权重无放回抽样：权重越大的元素越可能被抽中，但每个都有机会。
 *
 * 「换一批」的核心机制。如果种子/歌手取确定性 top-N，无论 salt 怎么变，
 * 候选永远是同样几个——上游相似接口对同一首歌固定返回同样 5 首，
 * 10 个相似位的候选池就恒定不变，重排的洗牌只能换顺序、换不了曲目。
 *
 * 权重开平方：压低头部的支配力，让高分项「大概率入选」而不是「必然入选」。
 * 权重 ≤0 的项不参与（它们本来就不该被召回）。
 */
export function weightedSample<T>(
  items: readonly T[],
  weightOf: (item: T) => number,
  n: number,
  rand: () => number,
): T[] {
  const pool = items
    .map((item) => ({ item, w: Math.sqrt(Math.max(0, weightOf(item))) }))
    .filter((x) => x.w > 0)
  const out: T[] = []
  while (out.length < n && pool.length > 0) {
    const total = pool.reduce((s, x) => s + x.w, 0)
    let r = rand() * total
    let idx = pool.length - 1
    for (let i = 0; i < pool.length; i++) {
      r -= pool[i].w
      if (r <= 0) {
        idx = i
        break
      }
    }
    out.push(pool[idx].item)
    pool.splice(idx, 1)
  }
  return out
}

/**
 * 选出用于「相似召回」的种子曲。
 *
 * 三条规则：
 *   1. **只取网易云曲目**——相似接口按网易云 songId 查，QQ/酷狗 id 传过去只会拿到空；
 *   2. **同一歌手只取一首**（取权重最高的）——多个种子若来自同一位歌手，相似结果
 *      会高度重合，等于把「只推一个歌手」换了个形式继续；
 *   3. **带 rand 时从加权 top `SEED_POOL` 里抽样**而不是确定性 top n——这是
 *      「换一批能换到不同歌」的前提；无 rand（首屏/自检）保持旧的确定性 top n。
 */
export function pickSeeds(
  entries: PlayStatsEntry[],
  n = SEED_SONGS,
  rand?: () => number,
): SeedSong[] {
  const best = new Map<string, { entry: PlayStatsEntry; weight: number }>()
  for (const e of entries) {
    if (!e.key?.startsWith('netease:')) continue
    const id = e.key.slice('netease:'.length)
    if (!/^\d+$/.test(id)) continue
    const w = entryWeight(e)
    if (w <= 0) continue
    const artist = primaryArtist(e.artist || '')
    const cur = best.get(artist)
    if (!cur || w > cur.weight) best.set(artist, { entry: e, weight: w })
  }
  const ranked = [...best.values()].sort((a, b) => b.weight - a.weight)
  const chosen = rand
    ? weightedSample(ranked.slice(0, SEED_POOL), (c) => c.weight, n, rand)
    : ranked.slice(0, n)
  return chosen.map(({ entry, weight }) => ({
    id: entry.key.slice('netease:'.length),
    name: entry.name,
    artist: entry.artist,
    weight,
  }))
}

/**
 * 熟悉通道的歌手选择：从画像 top `FAMILIAR_POOL` 里加权抽 n 位。
 *
 * 与 `pickSeeds` 同理——确定性 top-N 会让每批的熟悉歌手恒定不变。
 * 无 rand（首屏/自检）保持旧的确定性 top n。
 */
export function pickFamiliarArtists(
  artists: WeightedArtist[],
  n = ARTIST_SEEDS,
  rand?: () => number,
): WeightedArtist[] {
  if (!rand) return artists.slice(0, n)
  return weightedSample(artists.slice(0, FAMILIAR_POOL), (a) => a.weight, n, rand)
}

/**
 * 从相似结果里挑出「最有代表性的没听过的歌手」。
 *
 * 用途：相似接口每个种子只回 5 首，四个种子去重后常常只剩 12~15 首，铺 10 个相似位
 * 余量太薄（还要扣掉排除集与同歌手间隔）。这时拿这些新歌手再各搜一次，能一次性
 * 补进十几首**同风格且没听过**的歌，比放宽约束去借榜单曲更贴合「相似曲风」的语义。
 *
 * 排序依据是该歌手在相似结果里出现的次数——出现越多说明越靠近种子的风格核心。
 */
export function topNeighbourArtists(songs: Song[], heard: Set<string>, n = 2): string[] {
  const count = new Map<string, number>()
  for (const s of songs) {
    for (const a of splitArtists(s.artists || '')) {
      if (!a || heard.has(a)) continue
      count.set(a, (count.get(a) ?? 0) + 1)
    }
  }
  return [...count.entries()]
    .sort((x, y) => y[1] - x[1])
    .slice(0, n)
    .map(([a]) => a)
}

/** 历史里出现过的歌手集合（用于「优先没听过的歌手」排序） */
export function heardArtists(entries: PlayStatsEntry[]): Set<string> {
  const out = new Set<string>()
  for (const e of entries) for (const a of splitArtists(e.artist || '')) out.add(a)
  return out
}

// ── 候选池与重排 ─────────────────────────────────────────────────

export interface Candidate {
  song: Song
  from: CandidateSource
}

export interface RankedSong {
  song: Song
  from: CandidateSource
  /** 落在第几个位置（0 起），调试与「探索位」自检用 */
  slot: number
}

export type CandidatePools = Partial<Record<CandidateSource, Candidate[]>>

export interface RankOptions {
  /** 每个位置该出哪个来源；缺省用 buildSlotPlan() */
  plan?: CandidateSource[]
  maxPerArtist?: number
  minGap?: number
  rand?: () => number
}

/**
 * 探索位的固定落点：把榜单探索**均匀撒开**，而不是堆在末尾。
 *
 * 全堆尾部的话，用户听到第 17 首才发现「换风格了」，前半段仍是熟悉口味，
 * 探索等于没有；均匀撒点则每 5 首就来一首新的，与网易云日推的体感一致。
 */
export function exploreSlots(total: number, exploreCount: number): number[] {
  if (exploreCount <= 0) return []
  const step = total / exploreCount
  const out: number[] = []
  for (let i = 0; i < exploreCount; i++) {
    // 取每段的中点（20/4 时 step=5，中点为 2.5 → Math.round 进到 3）
    const pos = Math.min(total - 1, Math.max(0, Math.round(step * (i + 0.5))))
    if (!out.includes(pos)) out.push(pos)
  }
  return out
}

/**
 * 生成「第几位出哪个来源」的计划表。
 *
 * 顺序安排的目的（不是随便排的）：
 *   - 探索位均匀撒开（3/8/13/18），让换风格有节奏；
 *   - 熟悉曲放第 1/7/13 位而不是第 0 位，避免「一打开又是那些歌」的第一印象；
 *   - 余下相似/曲风按比例**交替**，不出现「10 首相似连着放完再放 4 首榜单」的成块感。
 */
export function buildSlotPlan(total = DAILY_TOTAL, quota = DAILY_QUOTA): CandidateSource[] {
  const plan = new Array<CandidateSource | null>(total).fill(null)

  // 探索位：均匀撒开
  const exploreCount = Math.min(quota.explore, total)
  for (const p of exploreSlots(total, exploreCount)) plan[p] = 'explore'

  // 熟悉位：靠前但不打头
  let fam = 0
  for (const p of FAMILIAR_SLOTS) {
    if (fam >= quota.familiar) break
    if (p < total && plan[p] === null) {
      plan[p] = 'familiar'
      fam++
    }
  }
  for (let p = 0; p < total && fam < quota.familiar; p++) {
    if (plan[p] === null) {
      plan[p] = 'familiar'
      fam++
    }
  }

  // 余下：similar / genre **按比例均匀**铺。
  // 不能写成「先塞完 genre 再补 similar」——那样 4 首曲风会全挤在前 4 位，
  // 尾巴上出现 6 连相似（`daily:verify` 会报「最长连续同类 6」）。
  const rest = plan.filter((x) => x === null).length
  const similarN = Math.min(quota.similar, rest)
  const genreN = Math.max(0, Math.min(quota.genre, rest - similarN))
  const span = similarN + genreN
  const genrePos = new Set<number>()
  for (let k = 1; k <= genreN; k++) {
    // 把 span 均分成 genreN 段，每段末尾放一首 genre（端点用 round 处理偏移）
    genrePos.add(Math.min(span - 1, Math.max(0, Math.round((k * span) / genreN) - 1)))
  }
  const tail: CandidateSource[] = []
  for (let i = 0; i < span; i++) tail.push(genrePos.has(i) ? 'genre' : 'similar')
  while (tail.length < rest) tail.push('similar')

  let ti = 0
  for (let p = 0; p < total; p++) {
    if (plan[p] === null) plan[p] = tail[ti++] ?? 'similar'
  }
  return plan as CandidateSource[]
}

/** 排除集：近 N 天完整听过的歌（key 与 titleArtistKey 双键，跨平台也能排除） */
export function buildExclusion(recent: PlayStatsEntry[]): Set<string> {
  const out = new Set<string>()
  for (const e of recent) {
    if (!isCompleted(e)) continue
    out.add(e.key)
    out.add(titleArtistKey(e.name, e.artist))
  }
  return out
}

/**
 * 「优先没听过的歌手」排序：把候选池重排成「新歌手在前」。
 *
 * 为什么需要：相似接口偶尔会返回**同一歌手的其他歌**（比如种子是周杰伦，返回里也有
 * 周杰伦的另一首），曲风榜里也可能混进你听过的歌手。若只是限制「单歌手 ≤2 首」，
 * 20 首里仍可能有一半是熟人。这里把新歌手整体前置，让贪心选取优先吃掉新歌手。
 */
export function preferUnheard(pool: Candidate[], heard: Set<string>): Candidate[] {
  const fresh: Candidate[] = []
  const known: Candidate[] = []
  for (const c of pool) {
    const a = primaryArtist(c.song.artists)
    if (a && heard.has(a)) known.push(c)
    else fresh.push(c)
  }
  return [...fresh, ...known]
}

/**
 * 按「位置计划」逐个填充，做去重 → 排除 → 同歌手打散。
 *
 * 每个位置的三级降级（顺序很重要）：
 *   严格取目标来源 → 放宽本来源约束再取 → 才去借其它来源。
 * 反过来的话，被「同歌手间隔」卡住的最后几首会被别的来源顶掉，
 * 出现「计划 10 首相似，实际只有 6 首」这种无声的配比失真。
 *
 * 约束按优先级放宽：同歌手间隔 → 单歌手上限 → 来源归属，保证永远填满。
 */
export function rankCandidates(
  pools: CandidatePools,
  excluded: Set<string>,
  opts: RankOptions = {},
): RankedSong[] {
  const plan = opts.plan ?? buildSlotPlan()
  const maxPerArtist = opts.maxPerArtist ?? MAX_PER_ARTIST
  const minGap = opts.minGap ?? MIN_ARTIST_GAP
  const rand = opts.rand ?? Math.random
  const total = plan.length
  const sources: CandidateSource[] = ['similar', 'genre', 'familiar', 'explore']

  // ── 1. 复制池子 + 去重 + 排除（跨来源也要去重：同一首歌可能既在榜单又在相似里）──
  const queue: Record<CandidateSource, Candidate[]> = {
    similar: [],
    genre: [],
    familiar: [],
    explore: [],
  }
  const seen = new Set<string>()
  for (const src of sources) {
    for (const c of shuffleWith(pools[src] ?? [], rand)) {
      const id = keyOf(c.song)
      const ta = titleArtistKey(c.song.name, c.song.artists)
      if (seen.has(id) || seen.has(ta)) continue
      if (excluded.has(id) || excluded.has(ta)) continue
      seen.add(id)
      seen.add(ta)
      queue[src].push({ song: c.song, from: src })
    }
  }

  // ── 2. 逐位填充 ──
  const counts = new Map<string, number>()
  const recentArtists: string[] = []
  const out: RankedSong[] = []

  /**
   * 从指定来源取第一个满足约束的曲目；strict=false 时放宽约束。
   *
   * 歌手上限统计**曲目里的所有歌手**（含 feat），只有「同歌手间隔」看第一歌手。
   * 只统计第一歌手会漏掉「合作曲里堆同一人」：说唱类歌单实测出现过
   * 连麻Swimming 以 feat 身份出现在 3 行里——用户视角仍是「三首同一个人」。
   */
  const take = (src: CandidateSource, strict: boolean): Candidate | null => {
    const pool = queue[src]
    for (let i = 0; i < pool.length; i++) {
      const c = pool[i]
      const names = splitArtists(c.song.artists || '')
      if (strict) {
        const a = primaryArtist(c.song.artists)
        if (a && recentArtists.includes(a)) continue
        if (names.some((n) => (counts.get(n) ?? 0) >= maxPerArtist)) continue
      }
      pool.splice(i, 1)
      return c
    }
    return null
  }

  for (let slot = 0; slot < total; slot++) {
    const want = plan[slot]
    const picked =
      take(want, true) ??
      take(want, false) ??
      sources
        .filter((x) => x !== want)
        .map((x) => take(x, false))
        .find((x) => x !== null) ??
      null
    if (!picked) break // 候选真的不够，提前收尾（不硬凑重复曲）

    const names = splitArtists(picked.song.artists || '')
    for (const n of names) counts.set(n, (counts.get(n) ?? 0) + 1)
    const a = primaryArtist(picked.song.artists)
    if (a) {
      recentArtists.push(a)
      if (recentArtists.length > minGap) recentArtists.shift()
    }
    out.push({ song: picked.song, from: picked.from, slot })
  }

  return out
}
