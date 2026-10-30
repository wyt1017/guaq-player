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

/** 每日推荐总曲数（20 = 16 首个性化 + 4 首榜单探索） */
export const DAILY_TOTAL = 20
/** 探索位占比（网易云同款的口径是 20%） */
export const EXPLORE_RATIO = 0.2
/** 单歌手在整张日推里的最大占位数 */
export const MAX_PER_ARTIST = 3
/** 同歌手最小间隔（中间至少隔几首） */
export const MIN_ARTIST_GAP = 2
/** 歌手通道取前 N 名（每名 1 次搜索请求） */
export const ARTIST_SEEDS = 5
/** 曲风通道最多取前 N 个高亲和度曲风榜 */
export const GENRE_SEEDS = 2
/** 完播判定阈值：本次收听段累计秒数 ≥ 时长 × 该比例即算「听完过」 */
export const COMPLETE_RATIO = 0.8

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

// ── 候选池与重排 ─────────────────────────────────────────────────

export type CandidateSource = 'artist' | 'genre' | 'explore'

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

export interface RankOptions {
  total?: number
  exploreCount?: number
  maxPerArtist?: number
  minGap?: number
  rand?: () => number
}

/**
 * 探索位的固定落点：把探索曲**均匀撒开**，而不是堆在末尾。
 *
 * 全部堆尾部的话，用户听到第 17 首才发现「换风格了」，前半段仍是熟悉口味，
 * 探索等于没有；均匀撒点则每 5 首就来一首新的，与网易云日推的体感一致。
 * 20 首 / 4 首探索 → 3、8、13、18。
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
 * 重排：去重 → 排除 → 同歌手打散 → 按 20% 比例撒入探索曲。
 *
 * 贪心一次成型的理由：这是「局部最优即可」的排序问题，20 首的规模上精确求解
 * 没有收益；约束按优先级逐级放宽，保证**永远填满**（宁可破一条约束，不能少一首歌）。
 *
 * 约束放宽顺序：同歌手间隔 → 单歌手上限 → 来源归属（探索位可先用个性化曲顶上）。
 */
export function rankCandidates(
  candidates: Candidate[],
  excluded: Set<string>,
  opts: RankOptions = {},
): RankedSong[] {
  const total = opts.total ?? DAILY_TOTAL
  const exploreCount = opts.exploreCount ?? Math.round(total * EXPLORE_RATIO)
  const maxPerArtist = opts.maxPerArtist ?? MAX_PER_ARTIST
  const minGap = opts.minGap ?? MIN_ARTIST_GAP
  const rand = opts.rand ?? Math.random

  // ── 1. 去重 + 排除 ──
  const seen = new Set<string>()
  const personal: Candidate[] = []
  const explore: Candidate[] = []
  for (const c of shuffleWith(candidates, rand)) {
    const id = keyOf(c.song)
    const ta = titleArtistKey(c.song.name, c.song.artists)
    if (seen.has(id) || seen.has(ta)) continue
    if (excluded.has(id) || excluded.has(ta)) continue
    seen.add(id)
    seen.add(ta)
    if (c.from === 'explore') explore.push(c)
    else personal.push(c)
  }

  const slots = exploreSlots(total, exploreCount)
  const slotSet = new Set(slots)

  // ── 2. 逐位填充 ──
  const counts = new Map<string, number>()
  const recentArtists: string[] = []
  const out: RankedSong[] = []

  /** 从池中挑第一个满足约束的曲目；strict=false 时放宽约束（兜底用） */
  const take = (pool: Candidate[], strict: boolean): Candidate | null => {
    for (let i = 0; i < pool.length; i++) {
      const c = pool[i]
      if (strict) {
        const a = primaryArtist(c.song.artists)
        if (a && recentArtists.includes(a)) continue
        if (a && (counts.get(a) ?? 0) >= maxPerArtist) continue
      }
      pool.splice(i, 1)
      return c
    }
    return null
  }

  for (let slot = 0; slot < total; slot++) {
    const wantExplore = slotSet.has(slot)
    // 降级顺序很关键：**先放宽本通道自己的约束，再去借另一个通道的曲目**。
    // 若反过来（先借探索曲），个性化池被「同歌手间隔」卡住的最后几首会被榜单曲顶掉，
    // 结果就是「个性化位被榜单占领」——实测 20 首里有 14 首来自榜单。
    const picked: Candidate | null = wantExplore
      ? (take(explore, true) ?? take(personal, false))
      : (take(personal, true) ?? take(personal, false) ?? take(explore, false))
    if (!picked) break // 候选真的不够，提前收尾（不硬凑重复曲）

    const a = primaryArtist(picked.song.artists)
    if (a) {
      counts.set(a, (counts.get(a) ?? 0) + 1)
      recentArtists.push(a)
      if (recentArtists.length > minGap) recentArtists.shift()
    }
    out.push({ song: picked.song, from: picked.from, slot })
  }

  return out
}
