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
import type { MusicSource, Song } from '../hooks/player/types'
import { isValidPlay, splitArtists } from './playStats'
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
 * 单批里「熟悉通道」的硬上限。
 *
 * 熟悉通道的池子是 `searchSongs(我常听的歌手)`，天然同质：实测冷启动/半冷启动下
 * 一张 20 首的日推里它能占 15 席（曲风通道因为榜单不覆盖华语流行恒为 0，空位全被它吃掉），
 * 结果整批变成「同一批人的其他歌 + 伴奏翻唱」。它应该只是「有落点」的保险，
 * 所以给一个硬上限，空位优先借榜单池（300 首，更新鲜）。
 */
const FAMILIAR_CAP = 4

/**
 * 目标来源没货时的借用顺序。
 *
 * **榜单（explore）优先于熟悉**：榜单池大且带外部信号，借它更像「推荐」；
 * 借熟悉池则只是把同质内容摊薄。原实现按固定顺序 similar→genre→familiar→explore 借，
 * 于是熟悉永远排在 explore 前面，先被抽干。
 */
const BORROW_ORDER: Record<CandidateSource, CandidateSource[]> = {
  similar: ['explore', 'genre', 'familiar'],
  genre: ['explore', 'similar', 'familiar'],
  familiar: ['explore', 'similar', 'genre'],
  explore: ['similar', 'genre', 'familiar'],
}

/**
 * 相似通道的种子曲数量：上游每个种子固定只给 5 首。
 *
 * 从 5 提到 8 的原因：5 个种子去重后实测只剩 **15 首**候选（`相似15(原始15)`），
 * 而相似位要 10 席 —— 排掉上一批之后每批只剩 1~2 首可用，空位全被熟悉通道吃掉，
 * 「换一批」于是变成同一批人的歌换顺序。8 个种子能把池子拉到 ~24 首，
 * 代价是每次生成多 3 个 simi 请求（并行，且只在日切/换一批时发生）。
 *
 * 注意「取」的方式不是确定性 top-N：见 `pickSeeds`——种子还要参与「换一批」轮换，
 * 否则每批的相似候选池恒定不变，洗牌只能换顺序。
 */
export const SEED_SONGS = 8
/** 种子候选池：真正下发请求前，从加权 top 这么多首里按 salt 抽 SEED_SONGS 个 */
export const SEED_POOL = 16
/**
 * 送检的种子候选数（大于最终需要的 SEED_SONGS）。
 *
 * 多抽 4 个是为了「脏种子被拒后仍能凑够相似位」：校验不是零成本（每个候选一次搜索），
 * 但也不能因为历史里有一首翻唱就少一个种子。常见路径下凑够 8 个即停，只有历史很脏时
 * 才会真的验到 12 个。
 */
export const SEED_CANDIDATES = 12
/** 校验后有效种子不足 4 个时，扩到 top24 再抽一轮（最多一轮） */
export const SEED_POOL_WIDE = 24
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
  /** 参与画像的曲目数（total 全量中权重 > 0 的） */
  songCount: number
  /** 其中达到有效播放门槛的曲目数——冷启动判定只看它 */
  validCount: number
  /** 收藏曲目数（收藏是独立于统计的正向信号） */
  favoriteCount: number
  /** 无任何**有效**历史与收藏时为 true → 调用方走冷启动 */
  coldStart: boolean
}

/**
 * 单曲权重。
 *
 * 三个信号各自的角色：
 *   完播（3.0）——最强的「我真的喜欢」，一首歌能听完说明耐受住了副歌；
 *   plays（0.6）——弱信号，**现在它只统计有效播放**（达标才 +1，见 playStats）；
 *   重播（0.3）——`plays` 超过完播次数说明用户主动回到开头，是单曲循环的特征。
 * 之所以让完播压过次数：循环一首 6 分钟的歌和连点 6 首短歌，前者才是偏爱。
 *
 * 有效播放系数（`VALID_WEIGHT` / `WEAK_WEIGHT`）是后加的，原因是个历史坑：
 * 旧存档里的 `plays` 是「点开次数」，一首 3 秒切走的歌也算 1 次，6 次误点就能
 * 超过认真听完一次（3.6）。所以这里不直接信 `plays` —— 先用 `isValidPlay`
 * 拿 seconds 复核一遍，不达标的条目把 plays 项归零、整体只留 15% 权重：
 * 保留「至少点过」这点弱信号（避免完全冷启动判空），但远不足以顶进画像 top。
 * 新写入的数据本来就干净，这道复核只对旧存档和「时长缺失」的情况起作用。
 */
const WEAK_WEIGHT = 0.15

/**
 * 未达标条目的**地板权重**。
 *
 * 为什么不能直接 `base * 0.15`：「只听了一小段」的条目 base 往往正好是 0
 * （未完播、次数被清零），乘任何系数还是 0 —— 于是这位歌手会从画像里彻底消失，
 * 与「从没点过」完全没有区别。真要命的是这类用户往往**只有**短收听，
 * 画像空掉就会被判成冷启动，界面直接退回榜单推荐。
 * 给一个大于 0、又远低于「勉强听完一首」（约 0.9）的地板值，让这些歌手
 * 留在画像末尾当候补，同时排不进 `pickFamiliarArtists` 的 top6。
 */
const WEAK_FLOOR = 0.2

export function entryWeight(e: Pick<PlayStatsEntry, 'plays' | 'seconds' | 'duration'>): number {
  const d = e.duration && e.duration > 0 ? e.duration : 0
  const seconds = Number.isFinite(e.seconds) ? e.seconds : 0
  const valid = isValidPlay(seconds, d)
  // 非有效播放一律不认次数：这个数在旧存档里就是「点开次数」
  const plays = valid && Number.isFinite(e.plays) ? e.plays : 0
  const completed = d > 0 ? Math.max(0, Math.floor(seconds / d + 0.2)) : 0
  const restarts = Math.max(0, plays - completed)
  const base = 3 * completed + 0.6 * plays + 0.3 * restarts
  if (valid) return base
  return Math.max(base * WEAK_WEIGHT, WEAK_FLOOR)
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
  let validCount = 0
  for (const e of stats.total) {
    const valid = isValidPlay(e.seconds, e.duration)
    if (valid) validCount++
    const w = entryWeight(e)
    if (w <= 0) continue
    const names = splitArtists(e.artist || '')
    const share = names.length > 0 ? w / names.length : 0
    // 歌手的 plays 只累加有效播放：这个数会展示成「最常听 N 次」，
    // 累加误点会让画像列表本身就在撒谎。seconds 是真时长，照实累加。
    for (const n of names) addWeight(n, share, valid ? e.plays || 0 : 0, e.seconds || 0)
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
    validCount,
    favoriteCount: favorites.length,
    // 冷启动判据必须看「有效播放」而不是「有没有记录」：早前只要点开过一次
    // （哪怕 1 秒）artists 就非空，于是拿一堆误点当口味去召回，推出来必然离谱。
    coldStart: artists.length === 0 || (validCount === 0 && favorites.length === 0),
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
  // 分母只数**有效播放**。把「点开 3 秒切走」也算进历史总量，会系统性稀释
  // 每一个曲风的命中率（跳过越多，所有曲风都越像「不像」），
  // 最后 `topGenres` 可能一个都选不出来，曲风通道直接空转。
  const valid = history.filter((e) => isValidPlay(e.seconds, e.duration))
  if (valid.length === 0 || lists.length === 0) {
    return lists.map((l) => ({ id: l.id, label: l.label, hits: 0, aff: 0, biased: 0 }))
  }
  const total = valid.length
  const out: GenreAffinity[] = lists.map((l) => {
    const keys = new Set(l.songs.map((s) => titleArtistKey(s.name, s.artists)))
    let hits = 0
    for (const e of valid) {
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
 * 送检前的种子候选（可跨源）。
 *
 * 与 `SeedSong` 的区别：这里保留**原始平台 key**，因为「身份核验」要按平台分别走
 * （网易 id 用腾讯搜索核验、腾讯/酷狗 id 用网易搜索恢复），核验完才知道该喂给
 * `simi` 的网易 id 是什么。直接在这里改写成网易 id 会把「核验失败」变成「静默丢种子」。
 */
export interface SeedCandidate {
  /** 统计里的原键（`source:id`），保留用于回溯与缓存 */
  key: string
  source: MusicSource
  /** 该平台内的 id（网易纯数字 / 腾讯 mid / 酷狗 hash） */
  id: string
  name: string
  artist: string
  duration?: number
  weight: number
}

/** 各平台 id 的合法形态：网易纯数字，其余为字母数字串 */
const SEED_ID_PATTERN: Record<MusicSource, RegExp> = {
  netease: /^\d+$/,
  tencent: /^[A-Za-z0-9]+$/,
  kugou: /^[A-Za-z0-9]+$/,
}

/**
 * 抽种子候选（供身份核验层消费）。
 *
 * 与 `pickSeeds` 的三条规则一致：① 只收指定平台；② 同一歌手只留权重最高的一首；
 * ③ 带 rand 时从加权 top `poolLimit` 里抽样，否则取确定性前 n。
 *
 * 单独抽成函数而不是直接改 `pickSeeds`：跨源恢复（腾讯/酷狗历史 → 网易 id）需要
 * 先看到候选的 `source/duration`，核验完才能生成 `SeedSong`；`pickSeeds` 保留原语义，
 * 现有调用方与自检不受影响。
 */
export function pickSeedCandidates(
  entries: PlayStatsEntry[],
  n = SEED_CANDIDATES,
  rand?: () => number,
  poolLimit = SEED_POOL,
  sources: MusicSource[] = ['netease'],
): SeedCandidate[] {
  const best = new Map<string, SeedCandidate>()
  const weightOf = new Map<string, number>()
  for (const e of entries) {
    const sep = e.key?.indexOf(':') ?? -1
    if (!e.key || sep <= 0) continue
    const source = e.key.slice(0, sep) as MusicSource
    if (!sources.includes(source)) continue
    const id = e.key.slice(sep + 1)
    if (!SEED_ID_PATTERN[source]?.test(id)) continue
    const w = entryWeight(e)
    if (w <= 0) continue
    const artist = primaryArtist(e.artist || '')
    const cur = weightOf.get(artist)
    if (cur === undefined || w > cur) {
      best.set(artist, {
        key: e.key,
        source,
        id,
        name: e.name,
        artist: e.artist,
        duration: e.duration && e.duration > 0 ? e.duration : undefined,
        weight: w,
      })
      weightOf.set(artist, w)
    }
  }
  const ranked = [...best.values()].sort((a, b) => b.weight - a.weight)
  const chosen = rand
    ? weightedSample(ranked.slice(0, poolLimit), (c) => c.weight, n, rand)
    : ranked.slice(0, n)
  return chosen
}

/**
 * 选出用于「相似召回」的种子曲（兼容旧语义：只取网易云、只校验 id 形态）。
 *
 * 新代码应走 `pickSeedCandidates` + `resolveSeeds`（含三重身份校验）；这个函数保留
 * 给不需要核验的场景（首屏自检、纯函数断言），行为与 1.10.0 完全一致。
 */
export function pickSeeds(
  entries: PlayStatsEntry[],
  n = SEED_SONGS,
  rand?: () => number,
): SeedSong[] {
  return pickSeedCandidates(entries, n, rand, SEED_POOL, ['netease']).map((c) => ({
    id: c.id,
    name: c.name,
    artist: c.artist,
    weight: c.weight,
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

/**
 * 「听过的歌手」集合——只收**有效播放**的曲目。
 *
 * 为什么不能收全部历史：这个集合有三处硬用途——① `preferUnheard` 把候选里的
 * 熟人排后，② 熟悉通道从画像 top 抽人，③ 决定「探索位」是否真的新鲜。
 * 点开 2 秒就切走的歌手被算进来，等于把陌生歌手提前标成熟人，
 * 结果是「该推的新面孔被压后，而他其实没听过」。有效播放门槛在 playStats 里。
 */
export function heardArtists(entries: PlayStatsEntry[]): Set<string> {
  const out = new Set<string>()
  for (const e of entries) {
    if (!isValidPlay(e.seconds, e.duration)) continue
    for (const a of splitArtists(e.artist || '')) out.add(a)
  }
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
  /**
   * 候选池已经按分预排序（`daily/score.ts`），跳过内部 `shuffleWith`。
   *
   * 若仍走随机洗牌，打分顺序会被打散、贪心取到的就不是高分候选。打分与洗牌
   * 是互斥的两条路：打分保证「质量优先」，洗牌保证「多样性」，同一批只能选一种。
   */
  presorted?: boolean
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
export function buildSlotPlan(
  total = DAILY_TOTAL,
  quota: Record<CandidateSource, number> = DAILY_QUOTA,
): CandidateSource[] {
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
    // presorted 时跳过洗牌，保留 `daily/score.ts` 打好的分数顺序
    const ordered = opts.presorted ? pools[src] ?? [] : shuffleWith(pools[src] ?? [], rand)
    for (const c of ordered) {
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
  /** 已取用的熟悉通道曲目数；上限见 FAMILIAR_CAP，候选不够时在收尾阶段放宽 */
  let familiarPicked = 0
  let familiarCap = FAMILIAR_CAP

  /**
   * 从指定来源取第一个满足约束的曲目；strict=false 时放宽约束。
   *
   * 歌手上限统计**曲目里的所有歌手**（含 feat），只有「同歌手间隔」看第一歌手。
   * 只统计第一歌手会漏掉「合作曲里堆同一人」：说唱类歌单实测出现过
   * 连麻Swimming 以 feat 身份出现在 3 行里——用户视角仍是「三首同一个人」。
   */
  const take = (src: CandidateSource, strict: boolean): Candidate | null => {
    // 熟悉通道是「有落点」的保险，不允许它把空位全填满：
    // 它的池子是「我听过歌手的搜索结果」，填满一批的观感就是「怎么又是这几个人」。
    if (src === 'familiar' && familiarPicked >= familiarCap) return null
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
      if (src === 'familiar') familiarPicked += 1
      return c
    }
    return null
  }

  /** 目标来源没货时按偏好顺序借一个；借不到返回 null */
  const borrow = (want: CandidateSource): Candidate | null => {
    for (const alt of BORROW_ORDER[want]) {
      const got = take(alt, false)
      if (got) return got
    }
    return null
  }

  for (let slot = 0; slot < total; slot++) {
    const want = plan[slot]
    // 三级降级：严格本来源 → 放宽本来源 → 借其它来源。
    //
    // 这里**必须逐个试、命中即止**。原实现写成
    // `sources.filter(x => x !== want).map(x => take(x, false)).find(...)`，
    // `map` 会把每个候选来源都 take 一次（take 内部会 splice 掉），
    // 于是除第一个命中之外的 2 首被静默丢弃 —— 每填一个空位最多废掉 3 首候选，
    // 池子被加速抽干，后面的批次自然越来越重复。
    const picked = take(want, true) ?? take(want, false) ?? borrow(want)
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

  // 兜底补位：熟悉通道被上限卡住、而其它池子也确实不够时，宁可放宽上限把位子填满，
  // 也不要在界面上给出一个 12 首的残缺批次。
  if (out.length < total) {
    familiarCap = total
    while (out.length < total) {
      const picked = take('familiar', false) ?? borrow('similar') ?? borrow('explore')
      if (!picked) break
      const names = splitArtists(picked.song.artists || '')
      for (const n of names) counts.set(n, (counts.get(n) ?? 0) + 1)
      const a = primaryArtist(picked.song.artists)
      if (a) {
        recentArtists.push(a)
        if (recentArtists.length > minGap) recentArtists.shift()
      }
      out.push({ song: picked.song, from: picked.from, slot: out.length })
    }
  }

  return out
}
