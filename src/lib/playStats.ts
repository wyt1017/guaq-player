// 本地听歌统计：有效播放次数 + 累计收听时长 + 时段分布。
// 纯前端 localStorage 实现，无任何后端依赖。
//
// ── 两个计数口径（改这里之前先读完这段）──────────────────────────
// `starts` = 点开次数（进入播放就 +1），`plays` = **有效播放次数**（达标才 +1）。
//
// 为什么必须分开：早期实现是「一进播放就 plays +1」，于是「点开 3 秒切走」和
// 「完整听完」在数据里完全等价。日推的画像、熟悉歌手、曲风分母全建在这份数据上，
// 误点几次就足以把一个陌生歌手顶进「熟悉歌手」，推荐会越推越偏。业界早就把这两件事
// 拆成两个事件：Last.fm 规范是「歌长于 30 秒，且播放达到一半时长或 4 分钟（先到者）
// 才允许 scrobble」，Navidrome/Subsonic 客户端也是起播只报 now playing、达标才提交。
// 这里照抄这个门槛（见 `playThresholdSeconds`），与规范的差异写在那函数上。
//
// 未达标的播放**不会丢**：`seconds` 照常累计（用户听过的每一秒都还在），
// 只是不计入 `plays`。所以统计页的「听过多久」一如既往，只有「听了几次」变严。
//
// 数据结构：
//   - days : { [day]: { [songKey]: { plays, starts, seconds } } }  按天拆分，只存三个数字
//   - total: { [songKey]: { key,name,artist,plays,starts,seconds,duration?,cover? } } 累计全集
//   - hours: { [day]: number[24] }                         按小时分桶的收听秒数
//
// 为什么 days 只存数字：曲目身份在 total 里已有全集，每天再存一份 name/artist/
// cover 是这份存档唯一的膨胀源（cover 是 80~120 字符的图床直链，180 天 × 50 首
// ≈ 9000 条重复）。展示时由 hydrateDay() 从 total 补齐，**一条记录都不丢**。
// 旧存档的 days 仍带完整字段，读取时兼容；首次进统计页会由 compactDays() 剥掉冗余
// （只剥字段，不删条目，见该函数注释）。
//
// 为什么 hours 不能从 days 推导：days 只存「某天某歌」的聚合秒数，
// 没有任何「这段收听发生在几点」的信息，24h×7d 的时段地图必须另存这份小时级数据。
// 代价是 hours 只对「本版本之后」的收听生效（老存档没有这份数据，无法回填）。

import { scopedKey } from './accountScope'
import { writeWithQuotaFallback } from './storageQuota'

export interface PlayStatsEntry {
  key: string
  name: string
  artist: string
  /**
   * **有效播放次数**（达标才 +1，门槛见 `playThresholdSeconds`）。
   * 旧存档里这个数是「点开次数」（早期实现的脏口径），读取侧一律用
   * `isValidPlay()` 配合 seconds 再判一次，不能直接信它。
   */
  plays: number
  /** 点开次数。旧存档无此字段，读取时按 `starts ?? plays` 兼容。 */
  starts?: number
  seconds: number
  /**
   * 曲目时长（**秒**，与 `Song.duration` 同单位）。
   * 旧存档无此字段，故可选——用于统计页重建 Song 时恢复进度条总长，
   * 以及判定有效播放门槛（没有它就只能按 30 秒兜底）。
   */
  duration?: number
  /**
   * 封面地址（远端原始 URL，非 guaq-media 包装）。旧存档无此字段，故可选。
   *
   * 为什么必须存进统计项：统计页是全量历史，绝大多数歌早已不在队列/收藏/歌单里，
   * 仅靠「按 key 去这三个集合里找」拿 cover 必然落空，整页几乎没有封面。
   * 存原始 URL 而非 coverUrl() 包装结果：guaq-media:// 只在桌面端有效，
   * 存档跨环境（Web 预览 / 桌面）读取时会被写死成不可用地址，故在渲染时才包装。
   */
  cover?: string
}

type SongMap = Record<string, PlayStatsEntry>

/**
 * 天记录（`days[日期][曲目主键]`）。
 *
 * **只存三个数字**（plays / starts / seconds）。曲目身份（name / artist / cover / duration）在 `total` 里已有
 * 全集副本，每天再存一遍是这份存档最主要的空间浪费：cover 是 80~120 字符的图床
 * 直链，180 天 × 50 首 ≈ 9000 条，光 cover 就占几百 KB，而且每天都在涨。
 *
 * 旧存档里的天记录仍带完整字段，读取时由 `hydrateDay()` 从 `total` 补齐 /
 * 兜底旧值 —— **一条记录都不会因为这次精简而丢失**，丢失的只是重复的副本。
 * 新写入只产生 `{plays, seconds}`；下面几个可选字段只为读旧存档保留。
 */
interface DayEntry {
  plays: number
  /**
   * 当天的点开次数。**新字段，不是旧存档遗留**，compactDays 必须保留它
   * （漏保留会让「点开 10 次 / 听完 3 次」在精简后变成两个 0）。
   */
  starts?: number
  seconds: number
  /** ↓ 旧存档遗留字段：只读兼容，新写入不再产生 */
  key?: string
  name?: string
  artist?: string
  cover?: string
  duration?: number
}

/** 一天的记录表 */
type DayMap = Record<string, DayEntry>

/** 时段桶：hours[YYYY-MM-DD] = 长度 24 的数组，每格是该小时内的收听秒数 */
type HourMap = Record<string, number[]>

/**
 * 云端恢复的日级**基线超出量**（相对本地逐曲合计的差额，见 mergeCloudDaily）。
 *
 * 云端只有「按天的聚合数字」，没有曲目明细，所以不能伪造 days/total 里的曲目；
 * 合并时把「本地 / 云端 / 24 桶之和」的最大值折算成「超出本地的基线」存下来：
 *   当日合计 = 本地逐曲合计 + 基线
 * 之后本机新增收听直接累加进本地逐曲记录，会在基线之上继续增长；
 * 重复恢复时基线只增不减（max），保证幂等且不重复计数。
 */
export interface CloudDayTotals {
  seconds: number
  plays: number
  songs: number
}

interface StatsStore {
  days: Record<string, DayMap>
  total: SongMap
  hours: HourMap
  /** 云端恢复的日级基线超出量；无云端数据时整个字段不存在（老存档格式不变） */
  cloudBase?: Record<string, CloudDayTotals>
}

const LS_STATS = 'guaq.stats'
const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/

// ── 有效播放门槛 ────────────────────────────────────────────────────
//
// 照抄 Last.fm scrobble 规范：「播放达到时长的一半，或 4 分钟，先到者算达标」。
// 与规范的两处**有意差异**：
//  1. 规范要求歌长于 30 秒才允许上报，短于此不计。本地曲库是正常单曲，但也有
//     十来秒的间奏/试听片段，直接判「永不计次」会让这类曲目在榜单里始终 0 次、
//     看起来像坏了。这里对短歌退化为「播到一半」，低于 30 秒的歌依然要真的听一半。
//  2. 时长未知时（旧存档没有 duration）按 30 秒兜底 —— 宁可宽一点，也不要让
//     一首确实听完的老歌永远进不了播放次数。
const FALLBACK_THRESHOLD_SECONDS = 30
const MAX_THRESHOLD_SECONDS = 240

/**
 * 两次 timeupdate 之间允许的最大位置增量（秒）。超过就当作拖动进度条。
 *
 * 原生 timeupdate 在 4~60Hz 之间，正常播放的增量远小于 1 秒；3 秒的余量是为了
 * 容忍后台节流、主线程卡顿造成的漏拍——那些情况下增量会偏大，但仍是真实播放，
 * 不该被误判成 seek 而丢掉秒数。
 */
const SEEK_TOLERANCE_SECONDS = 3

/**
 * 一首歌「算一次有效播放」所需的秒数。
 *
 * @param duration 曲目时长（秒）。缺失/非法时按 30 秒兜底。
 */
export function playThresholdSeconds(duration?: number): number {
  const d = duration && Number.isFinite(duration) && duration > 0 ? duration : 0
  if (d <= 0) return FALLBACK_THRESHOLD_SECONDS
  // 短歌（< 1 分钟）也取一半即可，不再额外加 30 秒地板
  return Math.min(d / 2, MAX_THRESHOLD_SECONDS)
}

/**
 * 一段收听是否构成「有效播放」。
 *
 * 这是**判断口径的唯一入口**：日推的画像、熟悉歌手、曲风分母都调它，
 * 不要在别处另写一份 `seconds > x`，否则两处口径会慢慢分叉（改一处忘另一处）。
 */
export function isValidPlay(seconds: number, duration?: number): boolean {
  if (!Number.isFinite(seconds) || seconds <= 0) return false
  return seconds >= playThresholdSeconds(duration)
}

/** 正在统计的曲目身份（与 trackPlay 入参同形） */
interface TrackIdentity {
  key: string
  name: string
  artist: string
  duration?: number
  cover?: string
}

// 正在收听的活跃段。
//   - start    ：本段**墙钟**起点，只用于把秒数按小时桶拆分（跨整点/午夜要用）
//   - playedMs ：本段**真实播放**毫秒，由 noteProgress 按音频时钟增量累加
//   - lastPos  ：上一次 noteProgress 的 currentTime（秒），用于算增量；null = 刚开段/刚恢复
//   - counted  ：本段是否已计过一次有效播放（达标即刻计数，避免等到切歌才落盘）
//   - paused   ：暂停中。暂停期间不累计 playedMs，恢复时重新对齐 lastPos
//
// 为什么秒数不能再用墙钟差：墙钟把缓冲卡顿、拖进度条、后台挂起都算成「在听」，
// 而有效播放门槛正是拿它当判据 —— 虚高的秒数会让「点开就拖到结尾」也达标。
// 音频时钟只在解码推进时走，天然排除这些情况。
let active: {
  song: TrackIdentity
  start: number
  playedMs: number
  lastPos: number | null
  /**
   * 上一次 noteProgress 的墙钟（performance.now 毫秒）。用于区分「拖动进度条」
   * 与「后台节流/主线程卡顿导致的 timeupdate 漏拍」：后者位置增量≈真实经过时间，
   * 属于真实播放，不能因为增量超过 3 秒就被当成 seek 丢掉。
   */
  lastWall: number | null
  counted: boolean
  paused: boolean
} | null = null

/**
 * 本地时区的 YYYY-MM-DD。
 * 用本地时区而不是 UTC，避免偏移让「今天」统计错位；也避免
 * `new Date('2026-10-14')` 那种按 UTC 解析、在东八区整体前移一天的问题。
 */
function dayKey(d = new Date()): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function emptyStore(): StatsStore {
  return { days: {}, total: {}, hours: {} }
}

/**
 * 严格清洗时段桶。存档跨版本存活且用户可手改，脏值一旦读进来，
 * 地图的「最大值」会被 Infinity / NaN 污染（整张图全暗或全亮）。
 * 只接受 YYYY-MM-DD 键与 24 个非负有限数，其余一律按 0 处理。
 */
function sanitizeHours(raw: unknown): HourMap {
  if (!raw || typeof raw !== 'object') return {}
  const out: HourMap = {}
  for (const [day, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!DAY_RE.test(day) || !Array.isArray(v)) continue
    const arr = new Array<number>(24).fill(0)
    for (let h = 0; h < 24; h++) {
      const n = Number(v[h])
      arr[h] = Number.isFinite(n) && n > 0 ? n : 0
    }
    out[day] = arr
  }
  return out
}

function nonNegInt(raw: unknown): number {
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0
}

/** 严格清洗云端日级基线：只接受合法日期与非负整数，脏值丢弃 */
function sanitizeCloudBase(raw: unknown): Record<string, CloudDayTotals> {
  const out: Record<string, CloudDayTotals> = {}
  if (!raw || typeof raw !== 'object') return out
  for (const [day, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!DAY_RE.test(day) || !v || typeof v !== 'object') continue
    const o = v as Record<string, unknown>
    const entry = {
      seconds: nonNegInt(o.seconds),
      plays: nonNegInt(o.plays),
      songs: nonNegInt(o.songs),
    }
    if (entry.seconds > 0 || entry.plays > 0 || entry.songs > 0) out[day] = entry
  }
  return out
}

/**
 * 损坏原始存档的兜底副本后缀（`guaq.stats.corrupt` / `guaq.stats@uid.corrupt`）。
 *
 * 为什么必须有它：这份存档是用户几个月的听歌资产，而 `load()` 解析失败时只能
 * 返回空存档；若下一次 `save()` 直接把空壳写回同一个 key，原始内容就被**不可逆
 * 覆盖**了。先把原样字符串另存一份，再让程序以空壳继续工作，至少给人工/后续
 * 修复留一条后路。这份副本是损坏原档的最后可恢复来源，配额告急时**不得自动删除**
 * （应急只释放 storageQuota 列出的可重建缓存）。
 */
const CORRUPT_SUFFIX = '.corrupt'
/** 配额失败时把最新存档同步到会话存储，页面 reload / 切换账号作用域也不会丢 */
const UNSAVED_SESSION_PREFIX = 'guaq.stats.unsaved:'

/**
 * 配额失败时暂存在内存里的「最新未落盘存档」。
 *
 * 为什么不能只是 warn 一下就算了：一次写失败后，下一次 `load()` 会读回旧盘，
 * 之后每一首歌都在**旧盘**上做「读-改-写」，每次都失败，等于整个会话的新增
 * 收听全部静默丢失。记住失败的那份（含本次新增），让后续 load 以它为准继续
 * 累加，等配额恢复（或下一次 save）时把整份最新数据补写回去。
 */
let unsaved: StatsStore | null = null
let unsavedKey = ''

function unsavedSessionKey(storageKey: string): string {
  return UNSAVED_SESSION_PREFIX + storageKey
}

/** 配额失败时留一份 sessionStorage 副本：reload / 切作用域（整页刷新）仍能接续 */
function writeUnsavedSession(storageKey: string, store: StatsStore): void {
  try {
    if (typeof sessionStorage === 'undefined') return
    sessionStorage.setItem(unsavedSessionKey(storageKey), JSON.stringify(store))
  } catch {
    /* sessionStorage 也不可用时只能保留内存副本 */
  }
}

function clearUnsavedSession(storageKey: string): void {
  try {
    if (typeof sessionStorage === 'undefined') return
    sessionStorage.removeItem(unsavedSessionKey(storageKey))
  } catch {
    /* ignore */
  }
}

function readUnsavedSession(storageKey: string): StatsStore | null {
  try {
    if (typeof sessionStorage === 'undefined') return null
    const raw = sessionStorage.getItem(unsavedSessionKey(storageKey))
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<StatsStore>
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      !parsed.days ||
      typeof parsed.days !== 'object' ||
      !parsed.total ||
      typeof parsed.total !== 'object'
    ) {
      sessionStorage.removeItem(unsavedSessionKey(storageKey))
      return null
    }
    const store: StatsStore = {
      days: parsed.days,
      total: parsed.total,
      hours: sanitizeHours(parsed.hours),
    }
    const cloudBase = sanitizeCloudBase(parsed.cloudBase)
    if (Object.keys(cloudBase).length > 0) store.cloudBase = cloudBase
    return store
  } catch {
    return null
  }
}

/** 只有写入成功的那个 key 才能清掉它的内存暂存（别的 key 成功不影响它） */
function markSaved(storageKey: string): void {
  if (unsavedKey === storageKey) {
    unsaved = null
    unsavedKey = ''
  }
  clearUnsavedSession(storageKey)
  quotaWarned = false
}

/** 把解析失败的原始存档另存一份（尽力而为，不抛错、不覆盖已有内容） */
function backupCorrupt(storageKey: string, raw: string | null, reason: unknown): void {
  if (!raw) return
  try {
    localStorage.setItem(storageKey + CORRUPT_SUFFIX, raw)
    console.warn(
      `[dbg] 听歌统计存档无法解析，已原样备份到 ${storageKey}${CORRUPT_SUFFIX}：`,
      reason,
    )
  } catch (e) {
    console.warn('[dbg] 听歌统计存档无法解析，且备份失败:', e)
  }
}

function load(): StatsStore {
  const storageKey = scopedKey(LS_STATS)
  // 上次写入因配额失败：内存里的那份才是最新数据，直接以它为准（后续 save 会重试落盘）
  if (unsaved && unsavedKey === storageKey) return unsaved
  // 页面 reload（含切账号作用域）后内存副本已清空，从 sessionStorage 接续；顺手重试落盘
  const fromSession = readUnsavedSession(storageKey)
  if (fromSession) {
    save(fromSession)
    return unsaved && unsavedKey === storageKey ? unsaved : fromSession
  }
  let raw: string | null = null
  try {
    // 账号分仓：不同账号的听歌历史互不可见，也不会互相污染上报
    raw = localStorage.getItem(storageKey)
    if (!raw) return emptyStore()
    const parsed = JSON.parse(raw) as Partial<StatsStore> & { cloudDays?: unknown }
    if (!parsed || typeof parsed !== 'object') {
      backupCorrupt(storageKey, raw, '存档不是对象')
      return emptyStore()
    }
    const store: StatsStore = {
      days: parsed.days ?? {},
      total: parsed.total ?? {},
      hours: sanitizeHours(parsed.hours),
    }
    // 空对象不落进内存，避免 save 时给老存档凭空多出一个字段
    const cloudBase = sanitizeCloudBase(parsed.cloudBase)
    if (Object.keys(cloudBase).length > 0) store.cloudBase = cloudBase
    // 旧版字段 cloudDays 存的是云端绝对日汇总（读取时与本地取 max），升级为
    // cloudBase（相对本地日记录的基线超出量）。必须在这里立刻落盘：若拖到下次
    // 保存，期间本机新增会让「超出量」变小，导致云端基线丢失。
    const legacy = sanitizeCloudBase(parsed.cloudDays)
    if (Object.keys(legacy).length > 0) {
      const merged: Record<string, CloudDayTotals> = { ...(store.cloudBase ?? {}) }
      for (const [day, c] of Object.entries(legacy)) {
        const local = localDayTotals(store, day)
        const hsum = hoursSumOf(store, day)
        const next = {
          seconds: Math.max(0, Math.max(local.seconds, c.seconds, hsum) - local.seconds),
          plays: Math.max(0, c.plays - local.plays),
          songs: Math.max(0, c.songs - local.songs),
        }
        const prev = merged[day]
        merged[day] = {
          seconds: Math.max(prev?.seconds ?? 0, next.seconds),
          plays: Math.max(prev?.plays ?? 0, next.plays),
          songs: Math.max(prev?.songs ?? 0, next.songs),
        }
      }
      store.cloudBase = merged
      save(store)
    }
    return store
  } catch (e) {
    // 解析/清洗异常：先留一份原始副本再退回空存档，绝不静默把原数据弄丢
    backupCorrupt(storageKey, raw, e)
    return emptyStore()
  }
}

/**
 * 配额写满时只告警一次，不删任何历史。
 *
 * 为什么不再「静默忽略」：写失败意味着**这一段收听记录直接丢掉**，而界面毫无
 * 提示——用户会以为统计坏了。这里不改数据（听歌历史是用户资产，任何裁剪都要
 * 用户明确同意），只把失败暴露到控制台，让「统计不涨」有据可查。
 */
let quotaWarned = false

function save(store: StatsStore): void {
  const storageKey = scopedKey(LS_STATS)
  let body: string
  try {
    body = JSON.stringify(store)
  } catch (e) {
    console.warn('[dbg] 听歌统计序列化失败，本次记录未落盘:', e)
    return
  }
  if (writeWithQuotaFallback(storageKey, body)) {
    markSaved(storageKey)
    return
  }
  // 仍写不进去：把最新存档留在内存 + sessionStorage，后续 load 都以它为准，下次 save 再重试。
  // 这样「一次配额写满」不会连锁吞掉整个会话后续的所有收听记录，也不会在 reload 后丢段。
  unsaved = store
  unsavedKey = storageKey
  writeUnsavedSession(storageKey, store)
  if (!quotaWarned) {
    quotaWarned = true
    console.warn(
      '[dbg] 听歌统计写入失败（可能是 localStorage 配额已满），最新记录暂存在内存与会话存储:',
      store,
    )
  }
}

/**
 * 把一条天记录补成完整的 `PlayStatsEntry`（展示层要 name/artist/cover）。
 *
 * 补齐顺序：**天记录自己的旧字段优先，其次 total**。
 * 为什么不是反过来：旧存档里某天的 name 是「那天播放时拿到的」，比 total 里
 * 后来被 `bump` 覆盖过的更贴近当天的实际（例如歌名被上游改过）。
 * 新存档的天记录只有 `{plays, seconds}`，两个可选字段都是 undefined，
 * 于是自然全部落到 total —— 这正是精简后仍能完整展示的原因。
 */
function hydrateDay(day: DayMap, key: string, total: SongMap): PlayStatsEntry {
  const d = day[key]
  const t = total[key]
  return {
    key,
    name: d?.name ?? t?.name ?? '',
    artist: d?.artist ?? t?.artist ?? '',
    plays: d?.plays ?? 0,
    // 旧存档没有 starts：退回到 plays（历史上点开即计数，两者本是同一个数）
    starts: d?.starts ?? t?.starts ?? d?.plays ?? t?.plays ?? 0,
    seconds: d?.seconds ?? 0,
    duration: d?.duration ?? t?.duration,
    cover: d?.cover ?? t?.cover,
  }
}

/** 取某一天的全部记录（已从 total 补齐身份字段），按需过滤掉空记录 */
function dayEntriesOf(store: StatsStore, day: string): PlayStatsEntry[] {
  const map = store.days[day]
  if (!map) return []
  const out: PlayStatsEntry[] = []
  for (const key of Object.keys(map)) {
    if (!map[key]) continue
    out.push(hydrateDay(map, key, store.total))
  }
  return out
}

/**
 * 确保 total 与当天都有一条该曲目的记录（只建骨架，不计数）。
 *
 * 为什么必须单独拆出来：`starts` 在**起播当刻**写，`plays` 要等达标才写，两者
 * 之间隔着几十秒。若都靠「先建完整对象再 +1」的写法，中间那段 `addSeconds()`
 * 会落在没有 key 的表上——秒数静默丢失，而统计页只会显示「听了 0 秒」。
 */
function ensureEntry(store: StatsStore, day: string, song: TrackIdentity): void {
  const prev = store.total[song.key]
  store.total[song.key] = {
    key: song.key,
    name: song.name,
    artist: song.artist,
    plays: prev?.plays ?? 0,
    // 旧存档没有 starts：历史上每次点开都记了一次 plays，拿它当初值最接近事实。
    // 这只是给展示用的补齐，不会回改任何已有数字。
    starts: prev?.starts ?? prev?.plays ?? 0,
    seconds: prev?.seconds ?? 0,
    // 保留已有时长；本次有新值时覆盖（首次播放时拿到的最准）
    duration: song.duration ?? prev?.duration,
    // 同 duration：本次拿到封面就更新，拿不到则沿用存档里的（避免被空值抹掉）
    cover: song.cover ?? prev?.cover,
  }
  const days = store.days[day] ?? {}
  // 天记录只存三个数字，曲目身份去 total 取（见 DayEntry 注释）。
  // 这里刻意不写 name/cover，否则每次播放都会把冗余字段重新写回去，精简就白做了。
  if (!days[song.key]) days[song.key] = { plays: 0, starts: 0, seconds: 0 }
  store.days[day] = days
}

/** 点开次数 +1（起播时调用；此时还谈不上「听过」） */
function countStart(store: StatsStore, day: string, song: TrackIdentity): void {
  ensureEntry(store, day, song)
  const t = store.total[song.key]
  t.starts = (t.starts ?? 0) + 1
  const d = store.days[day][song.key]
  // 天记录也走同一条兼容规则：旧存档当天没有 starts 时，用当天的 plays（历史上
  // 点开即计数）当初值。不这么做，「点开 3 次」的历史天会从 1 开始重数，
  // 和 total 的口径对不上，用户会看到「今天点开 1 次、累计点开 4 次」的矛盾。
  d.starts = (d.starts ?? d.plays ?? 0) + 1
}

/** 有效播放次数 +1（达到 playThresholdSeconds 时调用） */
function countPlay(store: StatsStore, day: string, song: TrackIdentity): void {
  ensureEntry(store, day, song)
  const t = store.total[song.key]
  t.plays = (t.plays ?? 0) + 1
  const d = store.days[day][song.key]
  d.plays = (d.plays ?? 0) + 1
}

function addSeconds(store: StatsStore, dayKey: string, key: string, seconds: number): void {
  const days = store.days[dayKey]
  const d = days?.[key]
  // 只改数字，保持精简结构；用展开保留旧存档可能残留的字段，便于 hydrate 时优先取用
  if (d && days) days[key] = { ...d, seconds: d.seconds + seconds }
  // 跨午夜/整点进入新的一天时该天还没有这条曲目：补一条只含秒数的精简记录
  // （plays/starts 为 0），否则这段真实收听在「某天某歌」明细里会消失。
  else if (store.total[key]) {
    const map = days ?? (store.days[dayKey] = {})
    map[key] = { plays: 0, starts: 0, seconds }
  }
  const t = store.total[key]
  if (t) store.total[key] = { ...t, seconds: t.seconds + seconds }
}

/**
 * 开始一段收听：只记「点开」并开表，**不记播放次数**。
 *
 * 计数交给 `noteProgress` —— 等真实播放时长达到门槛才 +1。同一首歌的连续播放段
 * 只计一次（暂停后恢复不重复计）；force=true 表示重新开始播放（单曲循环重播 /
 * 手动重播），此时会开一段新的统计，重新计时也重新等门槛。
 */
export function trackPlay(song: TrackIdentity, force = false): void {
  if (!song) return
  if (!force && active && active.song.key === song.key) {
    // 已在该歌的活跃段里：暂停后恢复只重新开表，绝不重复计一次播放次数
    if (active.paused) {
      active.paused = false
      active.start = Date.now()
      // 恢复时把位置基准清掉：暂停期间 currentTime 没动，但保险起见让下一拍重新对齐，
      // 避免「暂停前拖过进度条」留下的旧基准算出一次巨量增量。
      active.lastPos = null
      active.lastWall = null
    }
    return
  }
  // 换曲或重播：先把上一段结算掉。原实现在这里直接覆盖 active，
  // 于是「ended → 单曲循环重播」路径上最后一整首歌的秒数会随手消失
  // （settle 只在停播/暂停时跑，ended 时没跑）。
  if (active) settleActive()
  active = {
    song,
    start: Date.now(),
    playedMs: 0,
    lastPos: null,
    lastWall: null,
    counted: false,
    paused: false,
  }
  const store = load()
  countStart(store, dayKey(), song)
  save(store)
}

/**
 * 上报当前播放位置（秒），由 `<audio>` 的 timeupdate 驱动。
 *
 * 为什么按「位置增量」而不是「墙钟差」：缓冲卡住时墙钟照样在走，拖动进度条时
 * 位置一次跳很大。前者会凭空多出收听秒数，后者会让人「一拖就达标」——两者都会
 * 直接污染有效播放判定。这里只认 0 < 增量 ≤ `SEEK_TOLERANCE_SECONDS` 的推进，
 * 那才是真正解码播放出去的部分；更大的跳变一律当 seek，不计入，但要把基准
 * 对齐到新位置，否则下一次增量会算出负数。
 *
 * 秒数不在这里落盘（那是 settleActive 的事），只有**首次达标**时才写一次盘：
 * 用户可能听完一首就关窗口，那时 stopTrack 已经没机会执行了。
 */
export function noteProgress(key: string, position: number): void {
  if (!active || active.song.key !== key || active.paused) return
  if (!Number.isFinite(position) || position < 0) return
  const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
  if (active.lastPos === null || active.lastWall === null) {
    active.lastPos = position
    active.lastWall = now
    return
  }
  const delta = position - active.lastPos
  const wall = Math.max(0, (now - active.lastWall) / 1000)
  active.lastPos = position
  active.lastWall = now
  // 允许的上限 = 固定余量 3s，或「两次回调真实经过的墙钟 + 3s」取大者。
  //  - 正常 0.25s 一拍：上限仍是 3s，行为与旧版一致；
  //  - 窗口最小化/被遮挡时 Chromium 会节流 timeupdate，可能几秒甚至十几秒才来一拍，
  //    此时位置增量≈墙钟经过时间，是真实播放，若按固定 3s 一刀切会被误判成 seek；
  //  - 拖动进度条：位置增量远大于墙钟经过时间 → 仍会被判成 seek 丢弃。
  const allowed = Math.max(SEEK_TOLERANCE_SECONDS, wall + SEEK_TOLERANCE_SECONDS)
  if (delta <= 0 || delta > allowed) return
  active.playedMs += delta * 1000
  if (active.counted) return
  if (active.playedMs / 1000 < playThresholdSeconds(active.song.duration)) return
  active.counted = true
  const store = load()
  countPlay(store, dayKey(), active.song)
  save(store)
}

/**
 * 把当前活跃收听段已经攒下的秒数立刻结算落盘，但**不结束也不暂停**这段收听。
 *
 * 为什么必须有它：`settleActive` 此前只在暂停/切歌/出错时调用，用户一路听到
 * 关窗口（或整页 reload、进程被结束）时，上一段已累计的 playedMs 只活在内存里
 * —— 点开次数因为起播即落盘还在，秒数却少了一截。现在由 `installStatsLifecycleFlush`
 * 在 pagehide / beforeunload / 页面隐藏 / 周期定时器里调用它，把丢数据的窗口
 * 压到最小，同时不改变「同一段不重复计 plays」等既有口径。
 */
export function flushActiveTrack(): void {
  if (!active || active.paused) return
  settleActive()
  // 注意：**不能**在这里把 lastPos / lastWall 清空。
  // 清空后下一次 timeupdate 只会重新对齐基准、却不把「flush 到这一拍之间」的
  // 位置增量补回来：正常每 0.25s 一拍时只是每次少 0.25s；一旦窗口最小化到托盘
  // 后 Chromium 把 timeupdate 节流到 1s 甚至更久，切后台那一刻的 flush 会把
  // 整段后台收听吞掉（实测后台听 10 分钟回来只多记 0 秒就是这条路径）。
  // 保留基准时，下一拍 delta = 当前位置 - 上次回调位置，恰好把 flush 之后
  // 尚未结算的那一段补上，既不重复也不丢；期间真正的拖动仍由 allowed 上限拦住。
}

/**
 * 安装听歌统计的退出保护（幂等，可在渲染层入口安全调用）。
 *
 * 覆盖四条路径：关闭窗口/刷新（pagehide、beforeunload）、最小化到后台
 * （visibilitychange → hidden）、以及进程被强杀/崩溃前的周期兜底（30 秒一拍）。
 * 非浏览器环境（如 Node 自检脚本）直接跳过，不依赖 window/document。
 */
let flushInstalled = false
export function installStatsLifecycleFlush(): void {
  if (flushInstalled) return
  if (typeof window === 'undefined' || typeof document === 'undefined') return
  flushInstalled = true
  const flush = (): void => flushActiveTrack()
  window.addEventListener('pagehide', flush)
  window.addEventListener('beforeunload', flush)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flush()
  })
  // 崩溃/任务管理器强杀不会触发上面任何一个事件：周期结算把最坏丢失压到 ~30 秒
  window.setInterval(flush, 30_000)
}

/**
 * 把活跃段里已累计的真实播放秒数结算进统计，并把起点前移到当前时刻（保留活跃段）。
 * 供「暂停」与「结束」共用：暂停只结算、不清段；结束结算后再清段。
 *
 * 结算的是 `playedMs`（音频时钟累计），**不是墙钟差**——墙钟会把缓冲、挂起、
 * 拖进度条都算成收听。未达门槛的段落照样计入 seconds，只是不加 plays。
 */
function settleActive(): void {
  if (!active) return
  const startMs = active.start
  const played = active.playedMs / 1000
  active.playedMs = 0
  active.start = Date.now()
  if (played < 0.5) return // 忽略 <0.5s 的瞬断
  const store = load()
  // 时段桶与按天明细共用同一套整点切分：23:50 听到 00:10 的一段会分别落进
  // 「昨天 23 点」和「今天 0 点」，再各自记到对应当天的曲目明细里
  // （旧实现在此把整段都记到 settle 时刻的 dayKey()，跨午夜时昨天的秒数全跑到今天）。
  // addListening 内部按整点逐段调用 addSeconds，因此 days 与 hours 始终能对上。
  addListening(store, startMs, played, active.song.key)
  save(store)
}

/**
 * 暂停：结算已听秒数并停表，但**保留**活跃段 —— 恢复时由 trackPlay 重新开表，
 * 因 key 未变而不会重复计次。若像原来那样在此处清空 active，恢复时守卫失效，
 * 同一次真实收听会被反复 +1（实测 1 次可被记成 5 次）。
 */
export function pauseTrack(): void {
  if (!active || active.paused) return
  settleActive()
  active.paused = true
}

/** 结束当前活跃聆听段，把已累计的真实播放秒数结算进统计。切歌/结束/出错都应调用。 */
export function stopTrack(): void {
  if (!active) return
  // 暂停期间不产生收听（暂停时已结算过），只结算未暂停的那一段
  if (!active.paused) settleActive()
  active = null
}

/**
 * 把 `[startMs, startMs + seconds]` 这段收听时长按**小时桶**拆分累计。
 *
 * 为什么按墙钟边界切而不用「本次用了多久」的近似：段跨整点时若不切，
 * 一段 90 分钟的收听会被整块塞进起始那一个小时，地图上会凭空出现一堆竖条。
 * 逐小时桶累加后，每格的含义就是「这一小时里实际听了多少秒」，可加可汇总。
 */
function addListening(store: StatsStore, startMs: number, seconds: number, songKey: string): void {
  let t = startMs
  let remain = seconds
  // 循环步长至少一次跨一个整点，正常收听最多几十次；上限只为兜住
  // 时钟回拨 / 挂机造成的异常超长 elapsed，不让它把主线程卡住。
  let guard = 0
  while (remain > 0.5 && guard++ < 5000) {
    const d = new Date(t)
    const day = dayKey(d)
    const hour = d.getHours()
    // 下一个整点（setMinutes(60) 会自动进位到下一小时并清零分秒）
    const nextHour = new Date(d)
    nextHour.setMinutes(60, 0, 0)
    // 本小时还剩多少秒（至少 1，避免 t 恰好压在整点上时出现 0 长步进）
    const until = Math.max(1, (nextHour.getTime() - t) / 1000)
    const take = Math.min(remain, until)
    const arr = store.hours[day] ?? new Array<number>(24).fill(0)
    arr[hour] = (arr[hour] ?? 0) + take
    store.hours[day] = arr
    // 同一步把这段秒数记进**这一天**的曲目明细与累计，days 与 hours 永不打架
    addSeconds(store, day, songKey, take)
    t += take * 1000
    remain -= take
  }
  // 循环按 >0.5s 才走一步，最后不足 0.5s 的余量并入起始日，不白白丢掉
  if (remain > 0) addSeconds(store, dayKey(new Date(startMs)), songKey, remain)
}

/** 汇总到概览（秒数向上取整）。 */
export interface StatsSummary {
  todaySong: PlayStatsEntry | null
  /** 今日**有效播放**次数（达标才计） */
  todayPlayCount: number
  /** 今日点开次数（起播即计，含没听完就切走的） */
  todayStartCount: number
  todaySeconds: number
  totalPlayCount: number
  totalStartCount: number
  totalSeconds: number
  /** 今天有记录（点开或听过）的曲目总数（topToday 完整返回，仍用独立计数保持口径清晰） */
  todaySongCount: number
  topToday: PlayStatsEntry[]
  topAll: PlayStatsEntry[]
}

/** 把记录平铺成数组（total 用；那本身就是完整 Entry） */
function entriesOf(map: SongMap): PlayStatsEntry[] {
  return Object.values(map).filter((e) => e && e.key)
}

/**
 * 云端基线中超出本地逐曲合计的部分（恢复时只补一次到累计口径）。
 *
 * 为什么这样不会重复、不会倒退：
 *  · base 记录的是合并当时「云端/桶和 超过本地合计」的差额；之后本机新增直接
 *    写进 total，因此累计 = total 之和 + base 之和，云端超出量只计一次；
 *  · 重复恢复时 base 只增不减（见 mergeCloudDaily），不会重复累加，也不会变小；
 *  · 云端表没有 starts 字段，云端超出部分（含云端独有天）的点开次数用 plays 兜底，
 *    避免出现「点开 0 次却有播放」的矛盾。
 */
function cloudExcess(store: StatsStore): { seconds: number; plays: number; starts: number } {
  let seconds = 0
  let plays = 0
  for (const [day, b] of Object.entries(store.cloudBase ?? {})) {
    if (!DAY_RE.test(day)) continue
    seconds += b.seconds
    plays += b.plays
  }
  return { seconds, plays, starts: plays }
}

/** 某天的本地逐曲合计（不含云端基线） */
function localDayTotals(
  store: StatsStore,
  day: string,
): { seconds: number; plays: number; songs: number } {
  const map = store.days[day] ?? {}
  let seconds = 0
  let plays = 0
  for (const e of Object.values(map)) {
    if (!e) continue
    if (Number.isFinite(e.seconds)) seconds += e.seconds
    if (Number.isFinite(e.plays)) plays += e.plays
  }
  return { seconds: Math.round(seconds), plays, songs: Object.keys(map).length }
}

/** 某天 24 桶之和：逐桶四舍五入后求和，与 rowOf 上报的 hours 桶值严格一致 */
function hoursSumOf(store: StatsStore, day: string): number {
  const arr = store.hours[day]
  if (!arr) return 0
  let sum = 0
  for (let h = 0; h < 24; h++) {
    const v = arr[h]
    if (Number.isFinite(v) && v > 0) sum += Math.round(v)
  }
  return sum
}

/**
 * 某天合并后的日级汇总：本地逐曲合计 + 云端基线超出量。
 * seconds 再与 24 桶之和取最大，保证桶和永远不会超过日总量。
 * 恢复之后本机新增直接累加在本地逐曲记录上，因此会在基线上继续增长。
 */
function dayTotals(store: StatsStore, day: string): CloudDayTotals {
  const local = localDayTotals(store, day)
  const base = store.cloudBase?.[day]
  return {
    seconds: Math.max(local.seconds + (base?.seconds ?? 0), hoursSumOf(store, day)),
    plays: local.plays + (base?.plays ?? 0),
    songs: local.songs + (base?.songs ?? 0),
  }
}

export function summarize(store: StatsStore): StatsSummary {
  const todayKey = dayKey()
  // 「今日」必须走 dayEntriesOf：天记录只有 plays/seconds，
  // 曲目名与封面要从 total 补齐，否则统计页今日榜首会变成空白行。
  const todayAll = dayEntriesOf(store, todayKey)
  const todayEntries = todayAll.filter((e) => e.seconds > 0 || e.plays > 0)
  // 今天有记录的曲目：点开即算（starts>0）。之前只数 seconds/plays，刚点开还没结算的
  // 那首歌（starts=1、seconds=0）会被整个过滤掉，表现为「点了歌但今日点开 0 次 / 今日曲目 0」。
  const todaySongCount = todayAll.filter(
    (e) => e.seconds > 0 || e.plays > 0 || (e.starts ?? 0) > 0,
  ).length
  const today = dayTotals(store, todayKey)
  const todayBase = store.cloudBase?.[todayKey]
  const excess = cloudExcess(store)

  // 完整返回，不做 slice 截断：列表容器内滚动。截断会让用户误以为更早的记录丢了。
  const topToday = [...todayEntries].sort((a, b) => b.plays - a.plays || b.seconds - a.seconds)
  const topAll = entriesOf(store.total)
    .filter((e) => e.seconds > 0 || e.plays > 0)
    .sort((a, b) => b.plays - a.plays || b.seconds - a.seconds)

  return {
    todaySong: topToday[0] ?? null,
    // 今日/累计口径统一：本地逐曲 + 云端基线（合并后本机新增会继续累加）
    todayPlayCount: today.plays,
    // 点开次数用 starts；云端没有 starts，基线里的 plays 兜底为点开次数。
    // 这里用 todayAll（不过滤 seconds/plays）：点开即计数，刚起播的歌也应当算进去。
    todayStartCount:
      todayAll.reduce((s, e) => s + (e.starts ?? e.plays ?? 0), 0) + (todayBase?.plays ?? 0),
    todaySeconds: today.seconds,
    totalPlayCount: Object.values(store.total).reduce((s, e) => s + e.plays, 0) + excess.plays,
    totalStartCount:
      Object.values(store.total).reduce((s, e) => s + (e.starts ?? e.plays ?? 0), 0) +
      excess.starts,
    totalSeconds: Object.values(store.total).reduce((s, e) => s + e.seconds, 0) + excess.seconds,
    todaySongCount,
    topToday,
    topAll,
  }
}

/**
 * 秒 → 中文时长文案。放在统计模块里统一提供，而不是每个消费方各写一份：
 * 「今日已听」「累计收听」「地图峰值」必须同一口径，否则同一段时长会出现
 * 「62 秒」与「1 分钟」两种写法，看起来像两套数据。
 */
export function fmtDuration(sec: number): string {
  if (sec < 60) return `${Math.round(sec)} 秒`
  const m = Math.floor(sec / 60)
  if (m < 60) return `${m} 分钟`
  return `${Math.floor(m / 60)} 小时 ${m % 60} 分钟`
}

// ── 收听时间地图（24h × 7d 热力图）────────────────────────────────
// 数据来自 store.hours；只覆盖「本版本之后」的收听（老存档没有小时级数据，
// 无法回填，故地图刚上线时为空是预期行为，不是坏掉）。

/** 地图上的一个高峰格 */
export interface ListeningCell {
  /** 0 = 周一 … 6 = 周日 */
  weekday: number
  /** 0 ~ 23 */
  hour: number
  seconds: number
}

export interface ListeningMap {
  /** matrix[weekday][hour] = 秒；weekday 0 = 周一 */
  matrix: number[][]
  /** 全图最大格值（0 表示无数据）；UI 用它做颜色归一化 */
  maxSeconds: number
  /** 有小时级记录的天数 */
  activeDays: number
  /** 深夜（0:00–5:59）的累计秒数 */
  lateNightSeconds: number
  /** 听得最久的格子；无数据时为 null */
  peak: ListeningCell | null
}

/** 一天各小时（0..23）的汇总，行 = 周一..周日 */
export function mapOf(store: StatsStore): ListeningMap {
  const matrix = Array.from({ length: 7 }, () => new Array<number>(24).fill(0))
  let activeDays = 0
  let lateNightSeconds = 0

  for (const [day, arr] of Object.entries(store.hours)) {
    const m = DAY_RE.exec(day) // 键在写入时已由 dayKey 规范化，未匹配则跳过
    if (!m) continue
    // 必须用本地构造的 Date 取星期几：`new Date('2026-10-14')` 按 UTC 解析，
    // 在东八区会把日期整体前移一天，周几随之错位。
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
    if (Number.isNaN(d.getTime())) continue
    const weekday = (d.getDay() + 6) % 7 // JS 的 0=周日 → 这里的 0=周一
    let daySum = 0
    for (let hour = 0; hour < 24; hour++) {
      const s = arr[hour] ?? 0
      if (s <= 0) continue
      matrix[weekday][hour] += s
      daySum += s
      if (hour < 6) lateNightSeconds += s
    }
    if (daySum > 0) activeDays++
  }

  let maxSeconds = 0
  let peak: ListeningCell | null = null
  for (let weekday = 0; weekday < 7; weekday++) {
    for (let hour = 0; hour < 24; hour++) {
      const s = matrix[weekday][hour]
      if (s > maxSeconds) {
        maxSeconds = s
        peak = { weekday, hour, seconds: s }
      }
    }
  }

  return { matrix, maxSeconds, activeDays, lateNightSeconds, peak }
}

// ── 报告页派生数据（趋势 / 时段 / 歌手榜 / 连续天数）─────────────────
// 全部从既有的 days / total / hours 三份存档推导，**不新增存储字段**：
// 统计存档是用户的历史资产，改结构要迁移，而这些指标都能现算（数据量在
// 「几千首歌 × 若干天」量级，一次遍历几毫秒），不值得为它多存一份。

/** 趋势图上的一天 */
export interface DailyPoint {
  /** YYYY-MM-DD（本地时区） */
  day: string
  /** x 轴标签，如 "10/30" */
  label: string
  seconds: number
  plays: number
  isToday: boolean
}

/** 歌手榜的一项 */
export interface ArtistEntry {
  name: string
  plays: number
  seconds: number
  /** 该歌手最近一次有封面的曲目封面，用于榜单缩略图 */
  cover?: string
}

export interface StatsDigest {
  /** 最近 span 天（含今天），按时间正序，长度恒为 span */
  daily: DailyPoint[]
  /** 24 项，各小时的累计收听秒数 */
  hourly: number[]
  /** 峰值小时（0~23）；全为 0 时为 -1 */
  hourlyPeakHour: number
  /** 歌手榜（按收听时长降序） */
  artists: ArtistEntry[]
  /** 连续收听天数（今天还没听不算断，从昨天起算） */
  streakDays: number
  /** 有记录的总天数 */
  activeDays: number
  /** 平均每个「有记录的天」听了多久（秒）；无记录为 0 */
  avgSecondsPerActiveDay: number
  /** 最早一条记录的日期（YYYY-MM-DD）；无记录为 null */
  firstDay: string | null
  /** 累计收听时长最长的单曲 */
  longest: PlayStatsEntry | null
}

/**
 * 某天是否算「听过」：至少有一次播放或一秒时长。
 *
 * ⚠️ 不能再用 `e.key` 判断有效性：天记录精简后只有 `{plays, seconds}`，
 * 曲目主键是**对象键**而不是字段。曾经这里是 `if (e && e.key && …)`，
 * 精简后会让所有历史日期被判成「没听过」——连续天数、覆盖天数、活跃日均
 * 全部归零，而统计数字看起来还在，是最难发现的一类回归。
 */
function dayHasPlay(map: DayMap | undefined): boolean {
  if (!map) return false
  for (const e of Object.values(map)) {
    if (e && (e.plays > 0 || e.seconds > 0)) return true
  }
  return false
}

/** 某天是否有播放记录：本地逐曲记录或云端基线任一命中即可 */
function dayActive(store: StatsStore, day: string): boolean {
  if (dayHasPlay(store.days[day])) return true
  const b = store.cloudBase?.[day]
  return !!b && (b.seconds > 0 || b.plays > 0)
}

/** 全部活跃天（本地 ∪ 云端恢复），按日期升序 */
function activeDayKeys(store: StatsStore): string[] {
  const keys = new Set<string>()
  for (const k of Object.keys(store.days)) {
    if (DAY_RE.test(k) && dayActive(store, k)) keys.add(k)
  }
  for (const k of Object.keys(store.cloudBase ?? {})) {
    if (DAY_RE.test(k) && dayActive(store, k)) keys.add(k)
  }
  return [...keys].sort()
}

/**
 * 歌手名拆分：`周杰伦/费玉清`、`A & B`、`A、B` 这类合作曲要拆成两个歌手分别计入，
 * 否则「最常听的歌手」会被合作曲挤成一条奇怪的组合名。
 * 同一首歌里重复出现的名字只算一次（`A/A` 不会把播放数翻倍）。
 */
export function splitArtists(raw: string): string[] {
  const seen = new Set<string>()
  for (const part of raw.split(/[/&、,，]/)) {
    const name = part.trim()
    if (name) seen.add(name)
  }
  return [...seen]
}

/**
 * 统计页需要的全部派生指标（趋势 / 时段 / 歌手榜 / 连续天数）。
 *
 * 入参是**已经 load 好的 store**，自己不读 localStorage：页面每 5 秒刷新一次，
 * 若每个指标各自 `load()` + `JSON.parse` 一遍整份存档，歌多了以后是纯浪费，
 * 而且分开读会出现「趋势已更新、地图还是上一版」的错位（和地图那次同因）。
 * 统一由 `getStatsReport()` 读一次、算三份。
 */
export function digestOf(store: StatsStore, span = 14): StatsDigest {
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  const todayKey = dayKey(today)

  // ── 最近 span 天的趋势（含没有收听的空天，否则 x 轴会被压缩变形）──
  const daily: DailyPoint[] = []
  for (let i = span - 1; i >= 0; i--) {
    // 用 setDate 而不是「减 86400000 毫秒」：跨夏令时/闰秒时后者会漂移，
    // 国内虽无夏令时，但这函数将来被别人复用时不值得埋雷。
    const d = new Date(today)
    d.setDate(d.getDate() - i)
    const k = dayKey(d)
    // 本地逐曲 + 云端基线；seconds 同时保证不小于 24 桶之和（与 rowOf/summarize 同口径）
    const t = dayTotals(store, k)
    daily.push({
      day: k,
      label: `${d.getMonth() + 1}/${d.getDate()}`,
      seconds: t.seconds,
      plays: t.plays,
      isToday: k === todayKey,
    })
  }

  // ── 24 小时时段 ──
  const hourly = new Array<number>(24).fill(0)
  for (const arr of Object.values(store.hours)) {
    for (let h = 0; h < 24; h++) {
      const v = arr[h]
      if (Number.isFinite(v) && v > 0) hourly[h] += v
    }
  }
  let hourlyPeakHour = -1
  let peakVal = 0
  for (let h = 0; h < 24; h++) {
    if (hourly[h] > peakVal) {
      peakVal = hourly[h]
      hourlyPeakHour = h
    }
  }

  // ── 歌手榜 ──
  const artistMap = new Map<string, ArtistEntry>()
  for (const e of entriesOf(store.total)) {
    if (!(e.plays > 0 || e.seconds > 0)) continue
    for (const name of splitArtists(e.artist || '未知歌手')) {
      const cur = artistMap.get(name)
      if (cur) {
        cur.plays += e.plays || 0
        cur.seconds += e.seconds || 0
        if (!cur.cover && e.cover) cur.cover = e.cover
      } else {
        artistMap.set(name, {
          name,
          plays: e.plays || 0,
          seconds: e.seconds || 0,
          cover: e.cover,
        })
      }
    }
  }
  // 完整返回，不做 slice 截断：列表容器内滚动，避免用户误以为历史歌手数据丢了。
  const artists = [...artistMap.values()].sort((a, b) => b.seconds - a.seconds || b.plays - a.plays)

  // ── 连续天数 / 覆盖天数 / 最早记录 ──
  const dayKeys = activeDayKeys(store)
  const activeDays = dayKeys.length
  const firstDay = dayKeys[0] ?? null

  let streakDays = 0
  const cursor = new Date(today)
  // 今天还没听不该立刻显示「连续 0 天」——那会让每天早上一开页就看到断签。
  if (!dayActive(store, dayKey(cursor))) cursor.setDate(cursor.getDate() - 1)
  // 上限 4000 天只是防脏数据造成死循环（存档被手改成超长键时）
  for (let guard = 0; guard < 4000; guard++) {
    if (!dayActive(store, dayKey(cursor))) break
    streakDays++
    cursor.setDate(cursor.getDate() - 1)
  }

  const excess = cloudExcess(store)
  const totalSeconds =
    Object.values(store.total).reduce(
      (s, e) => s + (Number.isFinite(e?.seconds) ? e.seconds : 0),
      0,
    ) + excess.seconds

  let longest: PlayStatsEntry | null = null
  for (const e of entriesOf(store.total)) {
    if (e.seconds > 0 && (!longest || e.seconds > longest.seconds)) longest = e
  }

  return {
    daily,
    hourly,
    hourlyPeakHour,
    artists,
    streakDays,
    activeDays,
    avgSecondsPerActiveDay: activeDays > 0 ? totalSeconds / activeDays : 0,
    firstDay,
    longest,
  }
}

/** 统计页一次性需要的全部数据 */
export interface StatsReport {
  summary: StatsSummary
  map: ListeningMap
  digest: StatsDigest
}

/**
 * 精简旧存档里 `days` 的冗余字段（**只剥字段，不删任何记录**）。
 *
 * 背景：这份存档每天都在长，而 `days` 里每条记录都重复存了一份 name / artist /
 * cover / duration —— 而这些在 `total` 里已有全集。cover 是 80~120 字符的图床
 * 直链，180 天 × 50 首 ≈ 9000 条重复，是膨胀的唯一大头。
 *
 * 三条硬约束（改这个函数前务必守住）：
 *  1. **不删除任何条目**：不 `delete`、不 `splice`、不按日期/条数淘汰。
 *     用户明确要求「不可以删用户听歌历史」—— 这里剥离的是**重复副本**，
 *     曲目身份在 total 里仍然完整，`hydrateDay()` 能原样还原展示。
 *  2. **total 里查不到就不动**：万一某条天记录在 total 里没有对应（手改存档、
 *     极早期版本），保持原样，宁可多占几十字节也不冒丢身份的风险。
 *  3. **`hours` 完全不动**：它每天只有 24 个数字，是时段地图的唯一来源，
 *     体积可忽略（365 天 ≈ 55KB），没有任何精简必要。
 *
 * @returns 被精简的条数（0 表示存档本来就是新格式，无需写盘）
 */
function compactDays(store: StatsStore): number {
  let stripped = 0
  for (const map of Object.values(store.days)) {
    if (!map) continue
    for (const key of Object.keys(map)) {
      const e = map[key]
      if (!e) continue
      // total 没有这个 key：不碰
      if (!store.total[key]) continue
      // 已经是精简格式（只剩两个数字）：跳过，避免每次都重写
      const hasLegacy =
        e.key !== undefined ||
        e.name !== undefined ||
        e.artist !== undefined ||
        e.cover !== undefined ||
        e.duration !== undefined
      if (!hasLegacy) continue
      // starts 是新字段、不是冗余身份信息，必须原样保留：
      // 漏掉它会让「点开 10 次 / 听完 3 次」在精简后变成 0 次点开。
      map[key] = {
        plays: e.plays ?? 0,
        seconds: e.seconds ?? 0,
        ...(e.starts !== undefined ? { starts: e.starts } : {}),
      }
      stripped++
    }
  }
  return stripped
}

/** 精简只跑一次（模块级标志）：首次进统计页/首次取报表时把旧存档收干净 */
let compacted = false

/**
 * 统计页的唯一数据入口：**只读一次 localStorage**，算齐三份视图数据。
 *
 * 三者必须同源同刻，否则会出现「今日已听已经涨了、趋势柱还停在上一版」
 * 这种同一屏内自相矛盾的画面（页面 5 秒自动刷新，这种错位很容易被看见）。
 */
export function getStatsReport(span = 14): StatsReport {
  const store = load()
  // 首次调用顺手把旧存档的冗余字段剥掉（与用户主动「清理」无关，纯 schema 归一）。
  // 无变化时不写盘，所以第二亿次调用也不会产生 IO。
  if (!compacted) {
    compacted = true
    if (compactDays(store) > 0) save(store)
  }
  return { summary: summarize(store), map: mapOf(store), digest: digestOf(store, span) }
}

/**
 * 对外暴露「本地时区的今天」。
 *
 * 每日推荐要用「当天日期」当刷新 key，而 `dayKey` 是模块私有函数（内部各处的
 * 同名**参数**也叫 dayKey，直接导出会与形参混淆）。这里只包一层转出，保证
 * 日推的「今天」与统计页的「今天」是**同一口径**——若日推自己写一份
 * `toISOString().slice(0,10)`，东八区在 00:00–08:00 会整整差一天。
 */
export function localDayKey(d = new Date()): string {
  return dayKey(d)
}

/**
 * 今日上报行：与云端 `guaq_daily` 字段一一对应。
 *
 * 为什么不直接上传整份存档：`days`/`total`/`hours` 是全量历史，几百首歌就是
 * 几百 KB，每次同步都传一遍既慢又费额度；而云端只做「按天统计」，需要的
 * 就是这一天的一行数字。曲目身份（name/artist/cover）不上云，也更符合
 * 数据最小化的原则。
 *
 * 为什么是「当日累计」而不是「增量」：云端按 (user_id, day) 主键 upsert 覆盖，
 * 同一个值传多少次结果都一样。若改成增量，任何一次重传（断网恢复、
 * 定时器重叠、手动点同步）都会让时长翻倍，而且这种错很难从界面上看出来。
 */
export interface TodayRow {
  /** YYYY-MM-DD（本地时区） */
  day: string
  seconds: number
  plays: number
  /** 当天听过的不同曲目数 */
  songs: number
  /** 24 个时段桶 */
  hours: number[]
}

/** 把某一天的存档折算成一行上报数据（getTodayRow 与回填共用同一口径） */
function rowOf(store: StatsStore, day: string): TodayRow {
  // 本地逐曲合计 + 云端基线；seconds 取与 24 桶之和的较大值，避免桶和超过日总量
  const t = dayTotals(store, day)
  const rawHours = store.hours[day]
  return {
    day,
    seconds: t.seconds,
    plays: t.plays,
    songs: t.songs,
    hours: Array.from({ length: 24 }, (_, h) =>
      rawHours && Number.isFinite(rawHours[h]) ? Math.round(rawHours[h]) : 0,
    ),
  }
}

export function getTodayRow(): TodayRow {
  const store = load()
  return rowOf(store, dayKey())
}

/**
 * 本地全部（或最近 N 天）的日记录，用于登录后的**历史回填**。
 *
 * 为什么需要它：日常上报只传「今天」，所以昨天以前的数据永远上不了云 ——
 * 用户开了三个月播放器再登录，后台的「近 30 天」实际只有登录之后那几天，
 * 而他以为自己已经把历史同步过去了。这个落差双方都看不见。
 *
 * 回填是覆盖写（按 (用户, 日期) 主键 upsert），重复执行不会把数字算大，
 * 所以不需要「只跑一次」的强保证，标记只用来省掉无谓的重复请求。
 */
export function getAllDailyRows(limitDays = 180): TodayRow[] {
  const store = load()
  const days = activeDayKeys(store).slice(-Math.max(1, limitDays))
  return days.map((d) => rowOf(store, d))
}

/** 云端返回的一行日汇总（字段与 guaq_daily 一致，允许缺省/脏值，合并时清洗） */
export interface CloudDayRow {
  day: string
  seconds?: number
  plays?: number
  songs?: number
  hours?: number[]
}

export interface CloudMergeResult {
  /** 本次是否改写了本地存档（false 时未写盘） */
  changed: boolean
  /** 新增的云端日（本地此前没有该日的云端下限） */
  addedDays: number
  /** 已有云端下限但本次被更大值抬高的天数 */
  updatedDays: number
}

function sanitizeCloudHours(raw: unknown): number[] {
  const arr = new Array<number>(24).fill(0)
  if (!Array.isArray(raw)) return arr
  for (let h = 0; h < 24; h++) arr[h] = nonNegInt(raw[h])
  return arr
}

/**
 * 把云端日汇总合并进本地听歌统计（登录后恢复用）。
 *
 * 合并规则（已确认）：
 *  · 按天取并集：云端独有的天补入，本地独有的天保留；
 *  · 恢复时把云端值并入本地日记录作为**基线**：
 *      当日合计 = 本地逐曲合计 + 基线
 *    基线 = max(旧基线, max(本地, 云端, 24 桶之和) - 本地)；
 *    合并当时当日合计即「本地 / 云端 / 24 桶之和」三者最大值，
 *    之后本机新增收听直接累加进本地逐曲记录，会在基线上继续增长；
 *  · hours 逐桶取最大（之后本机新增直接累加在桶上）；
 *  · 只增不减：基线取 max，重复恢复幂等、不重复计数，total 不倒退；
 *  · 云端只有日级聚合、没有曲目明细：不往 days/total 里伪造曲目，基线单独存在
 *    cloudBase；累计口径（summarize/digestOf）用 cloudExcess 把基线超出量补一次。
 *
 * 幂等：同一批行重复合并结果一致，第二次起 changed=false 不写盘。
 */
export function mergeCloudDaily(rows: ReadonlyArray<CloudDayRow>): CloudMergeResult {
  const result: CloudMergeResult = { changed: false, addedDays: 0, updatedDays: 0 }
  if (!Array.isArray(rows) || rows.length === 0) return result

  const store = load()
  const cloudBase: Record<string, CloudDayTotals> = { ...(store.cloudBase ?? {}) }
  let touched = false

  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    const day = typeof row.day === 'string' ? row.day : ''
    if (!DAY_RE.test(day)) continue

    const seconds = nonNegInt(row.seconds)
    const plays = nonNegInt(row.plays)
    const songs = nonNegInt(row.songs)
    const hours = sanitizeCloudHours(row.hours)

    let dayChanged = false

    // ① hours 逐桶取最大；本地原本没有该日桶时按 0 起算
    const existing = store.hours[day]
    const mergedHours = Array.from({ length: 24 }, (_, h) =>
      Math.max(
        existing && Number.isFinite(existing[h]) && existing[h] > 0 ? existing[h] : 0,
        hours[h],
      ),
    )
    const hoursChanged = mergedHours.some((v, h) => !existing || existing[h] !== v)
    if (hoursChanged && mergedHours.some((v) => v > 0)) {
      store.hours[day] = mergedHours
      dayChanged = true
    }

    // ② 日级基线超出量：合并当时当日合计取「本地 / 云端 / 24 桶之和」最大值，
    //    再折算成相对本地的差额；旧基线取 max 保证重复恢复幂等且不重复计数。
    const local = localDayTotals(store, day)
    const hsum = hoursSumOf(store, day)
    const targetSeconds = Math.max(local.seconds, seconds, hsum)
    const targetPlays = Math.max(local.plays, plays)
    const targetSongs = Math.max(local.songs, songs)
    const had = cloudBase[day]
    const next: CloudDayTotals = {
      seconds: Math.max(had?.seconds ?? 0, Math.max(0, targetSeconds - local.seconds)),
      plays: Math.max(had?.plays ?? 0, Math.max(0, targetPlays - local.plays)),
      songs: Math.max(had?.songs ?? 0, Math.max(0, targetSongs - local.songs)),
    }
    if (next.seconds > 0 || next.plays > 0 || next.songs > 0) {
      if (!had) {
        cloudBase[day] = next
        dayChanged = true
        result.addedDays++
      } else if (
        next.seconds !== had.seconds ||
        next.plays !== had.plays ||
        next.songs !== had.songs
      ) {
        cloudBase[day] = next
        dayChanged = true
        result.updatedDays++
      }
    }

    if (dayChanged) touched = true
  }

  if (touched) {
    if (Object.keys(cloudBase).length > 0) store.cloudBase = cloudBase
    save(store)
    result.changed = true
  }
  return result
}

/**
 * 注：原本这里有一组 `TopSong` / `getTodayTopSongs()`，用于把「当天播放最多的前 10 首」
 * 随每日上报一起推到 `guaq_daily.top_songs`。2026-11 已整套移除 —— 云开发按 CU 计费后，
 * 上报一次的成本几乎全是「实例冷启动」（约 32 点），多传 10 首歌的 JSON 一分钱不省，
 * 而它带来的「后台今日最常听」价值远小于多一次唤醒的代价。
 * 数据库里的 `top_songs` 列保留（历史数据还在），但不再写入。
 */

/** 每日推荐的画像输入：一次 load 出「全量 + 近 N 天」两视图 */
export interface StatsWindow {
  /** total 全量，按播放次数降序（打分不依赖顺序，仅便于调试阅读） */
  total: PlayStatsEntry[]
  /**
   * 近 days 天出现过的曲目，**同 key 已合并**：
   * 窗口内多次播放的 seconds 累加、plays 累加，便于判定「这段日子里是否听完过」。
   */
  recent: PlayStatsEntry[]
}

/**
 * 每日推荐的口径数据源（与 `getStatsReport` 一样只读一次 localStorage）。
 *
 * 为什么不复用 `getStatsReport().digest`：digest 的 daily 只有「每天总秒数」，
 * 没有「某天听了哪首」，而「排除近 7 天完整听过的歌」必须精确到曲目。
 * 这里直接按天扫 days，窗口内按 key 合并——**不新增任何存储字段**。
 */
export function statsWindow(days = 7): StatsWindow {
  const store = load()
  const today = new Date()
  today.setHours(0, 0, 0, 0)

  const merged = new Map<string, PlayStatsEntry>()
  for (let i = 0; i < Math.max(1, days); i++) {
    const d = new Date(today)
    d.setDate(d.getDate() - i)
    const map = store.days[dayKey(d)]
    if (!map) continue
    for (const key of Object.keys(map)) {
      const e = map[key]
      // 天记录精简后没有 key/name/cover，身份全部由 hydrateDay 从 total 补齐
      if (!e) continue
      const h = hydrateDay(map, key, store.total)
      const cur = merged.get(key)
      if (cur) {
        cur.plays += Number.isFinite(h.plays) ? h.plays : 0
        cur.seconds += Number.isFinite(h.seconds) ? h.seconds : 0
        // 合并时保留首次拿到的封面/时长（同一 key 的这些字段恒等，取谁都一样）
        if (!cur.cover && h.cover) cur.cover = h.cover
        if (!cur.duration && h.duration) cur.duration = h.duration
      } else {
        merged.set(key, h)
      }
    }
  }

  const recent = [...merged.values()].filter((e) => e.plays > 0 || e.seconds > 0)
  const total = entriesOf(store.total)
    .filter((e) => e.plays > 0 || e.seconds > 0)
    .sort((a, b) => b.plays - a.plays || b.seconds - a.seconds)
  return { total, recent }
}

// ── 封面补齐 ─────────────────────────────────────────────────────────
// `PlayStatsEntry.cover` 是后加的字段：本版本之前的记录里根本没有它，
// 而统计页是全量历史，这些歌绝大多数早已不在队列/收藏/歌单里，
// `lookup()` 找不到 → 整页灰方块。这里提供「找出缺口 / 写回封面 / 记住补不到」
// 三个纯存储操作，真正的联网补全在 `lib/coverBackfill.ts`（保持本模块不碰网络）。

/** 「已经试过但补不到封面」的 key，避免每次打开统计页都把同一批失败曲重搜一遍 */
const LS_COVER_MISS = 'guaq.stats.coverMiss'
/** 记住上限：只影响「要不要再试一次」，不是业务数据，不必无限增长 */
const COVER_MISS_CAP = 800

function loadMissedCovers(): Set<string> {
  try {
    const raw = localStorage.getItem(scopedKey(LS_COVER_MISS))
    const arr = raw ? (JSON.parse(raw) as unknown) : []
    return new Set(Array.isArray(arr) ? arr.filter((k): k is string => typeof k === 'string') : [])
  } catch {
    return new Set()
  }
}

function saveMissedCovers(keys: Set<string>): void {
  try {
    // 超限时从最早的开始丢（Set 保持插入顺序），旧 key 大概率已经不再出现
    const arr = [...keys]
    localStorage.setItem(scopedKey(LS_COVER_MISS), JSON.stringify(arr.slice(-COVER_MISS_CAP)))
  } catch {
    /* 隐私模式等忽略 */
  }
}

/** 一条待补封面的曲目 */
export interface CoverGap {
  key: string
  name: string
  artist: string
}

/**
 * 列出「有收听记录但没有封面」的曲目，按播放次数降序。
 *
 * 只从 `total` 里取：同一首歌在 total 与各天里是两份独立对象，total 覆盖全集，
 * 且写回时 `setCovers` 会同时更新两者。
 */
export function listMissingCovers(limit = 24): CoverGap[] {
  const store = load()
  const missed = loadMissedCovers()
  const out: CoverGap[] = []
  for (const e of entriesOf(store.total).sort((a, b) => b.plays - a.plays)) {
    if (out.length >= limit) break
    if (!e.key || e.cover || missed.has(e.key)) continue
    out.push({ key: e.key, name: e.name, artist: e.artist })
  }
  return out
}

/**
 * 批量写回补到的封面，**一次 load + 一次 save**。
 *
 * 为什么必须有批量版本：`save()` 会把整份存档（days + total + hours）重新
 * `JSON.stringify` 一遍，而 `load()` 每次都要把整份存档 `JSON.parse` 回来。
 * 补封面是「一屏 24 条」的批量场景，逐条调 `setCover` 就是 24 轮
 * 「全量反序列化 → 改一个字段 → 全量序列化」——歌多了以后完全是无谓开销，
 * 而且中间任何一次写失败都会让已有结果与存档不一致。
 *
 * 语义与 setCover 完全一致：只在原本没有封面时写，绝不覆盖已有值
 * （已有值是当时播放时拿到的，比事后按名字重搜的更可信）。
 *
 * @returns 实际写入的条数（原本已有封面 / 存档里没有该 key 的不计）
 */
export function setCovers(entries: ReadonlyArray<{ key: string; cover: string }>): number {
  if (entries.length === 0) return 0
  const store = load()
  let changed = 0
  for (const { key, cover } of entries) {
    if (!key || !cover) continue
    const e = store.total[key]
    // total 是全集，它没有封面才值得写
    if (!e || e.cover) continue
    e.cover = cover
    // **只写 total，不再往每个天记录里灌一份 cover**：
    // 天记录展示时由 hydrateDay 从 total 取，rep 一份只会让精简白做
    // （24 条补封面 × 180 天 ≈ 4300 份重复 URL，正是要消灭的膨胀来源）。
    changed++
  }
  if (changed > 0) save(store)
  return changed
}

/**
 * 把补到的封面写回存档。
 * 单条场景的便捷包装，内部走批量接口——避免出现两套写盘语义。
 * 只写 `total`（全集），天记录展示时从 total 取，不重复存。
 */
export function setCover(key: string, cover: string): boolean {
  return setCovers([{ key, cover }]) > 0
}

/**
 * 批量记下「这些歌补不到封面」，**一次 load + 一次 save**。
 * 与 setCovers 同一理由：补封面是批量场景，逐条写会把这份存档重复读写 N 遍。
 * @returns 本次新增的条数（已存在的不计）
 */
export function markCoverMisses(keys: readonly string[]): number {
  if (keys.length === 0) return 0
  const missed = loadMissedCovers()
  const before = missed.size
  for (const k of keys) if (k) missed.add(k)
  const added = missed.size - before
  if (added > 0) saveMissedCovers(missed)
  return added
}

/** 记下「这首歌补不到封面」，下次不再重搜 */
export function markCoverMiss(key: string): void {
  markCoverMisses([key])
}
