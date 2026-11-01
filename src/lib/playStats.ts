// 本地听歌统计：播放次数 + 累计收听时长 + 时段分布。
// 纯前端 localStorage 实现，无任何后端依赖。
// 数据结构：
//   - days : { [day]: { [songKey]: { plays, seconds } } }  按天拆分，只存两个数字
//   - total: { [songKey]: { key,name,artist,plays,seconds,duration?,cover? } } 累计全集
//   - hours: { [day]: number[24] }                         按小时分桶的收听秒数
//
// 为什么 days 只存两个数字：曲目身份在 total 里已有全集，每天再存一份 name/artist/
// cover 是这份存档唯一的膨胀源（cover 是 80~120 字符的图床直链，180 天 × 50 首
// ≈ 9000 条重复）。展示时由 hydrateDay() 从 total 补齐，**一条记录都不丢**。
// 旧存档的 days 仍带完整字段，读取时兼容；首次进统计页会由 compactDays() 剥掉冗余
// （只剥字段，不删条目，见该函数注释）。
//
// 为什么 hours 不能从 days 推导：days 只存「某天某歌」的聚合秒数，
// 没有任何「这段收听发生在几点」的信息，24h×7d 的时段地图必须另存这份小时级数据。
// 代价是 hours 只对「本版本之后」的收听生效（老存档没有这份数据，无法回填）。

import { scopedKey } from './accountScope'

export interface PlayStatsEntry {
  key: string
  name: string
  artist: string
  plays: number
  seconds: number
  /** 曲目时长（毫秒）。旧存档无此字段，故可选——用于统计页重建 Song 时恢复进度条总长。 */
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
 * **只存两个数字**。曲目身份（name / artist / cover / duration）在 `total` 里已有
 * 全集副本，每天再存一遍是这份存档最主要的空间浪费：cover 是 80~120 字符的图床
 * 直链，180 天 × 50 首 ≈ 9000 条，光 cover 就占几百 KB，而且每天都在涨。
 *
 * 旧存档里的天记录仍带完整字段，读取时由 `hydrateDay()` 从 `total` 补齐 /
 * 兜底旧值 —— **一条记录都不会因为这次精简而丢失**，丢失的只是重复的副本。
 * 新写入只产生 `{plays, seconds}`；下面几个可选字段只为读旧存档保留。
 */
interface DayEntry {
  plays: number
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

interface StatsStore {
  days: Record<string, DayMap>
  total: SongMap
  hours: HourMap
}

const LS_STATS = 'guaq.stats'
const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/
// 正在收听的活跃时段：用于把「播放起始 → 现在」按真实墙钟累计进 seconds。
// paused 表示用户暂停中：暂停期间停表（不计入），恢复时重新起算但不重复计次。
// 必须区分「结算秒数」与「结束活跃段」——若暂停直接清空 active，恢复时
// trackPlay 的「同段去重」守卫失效，会把一次收听记成多次。
let active: { key: string; start: number; paused: boolean } | null = null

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

function load(): StatsStore {
  try {
    // 账号分仓：不同账号的听歌历史互不可见，也不会互相污染上报
    const raw = localStorage.getItem(scopedKey(LS_STATS))
    if (!raw) return emptyStore()
    const parsed = JSON.parse(raw) as Partial<StatsStore>
    if (!parsed || typeof parsed !== 'object') return emptyStore()
    return {
      days: parsed.days ?? {},
      total: parsed.total ?? {},
      hours: sanitizeHours(parsed.hours),
    }
  } catch {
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
  try {
    localStorage.setItem(scopedKey(LS_STATS), JSON.stringify(store))
  } catch (e) {
    if (!quotaWarned) {
      quotaWarned = true
      console.warn('[dbg] 听歌统计写入失败（可能是 localStorage 配额已满），本次记录未落盘:', e)
    }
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

function bump(
  store: StatsStore,
  dayKey: string,
  song: { key: string; name: string; artist: string; duration?: number; cover?: string },
): void {
  // total 保留完整身份（它是全集，只存一份，代价可忽略）
  const prev = store.total[song.key]
  store.total[song.key] = {
    key: song.key,
    name: song.name,
    artist: song.artist,
    plays: (prev?.plays ?? 0) + 1,
    seconds: prev?.seconds ?? 0,
    // 保留已有时长；本次有新值时覆盖（首次播放时拿到的最准）
    duration: song.duration ?? prev?.duration,
    // 同 duration：本次拿到封面就更新，拿不到则沿用存档里的（避免被空值抹掉）
    cover: song.cover ?? prev?.cover,
  }

  // 天记录只记两个数字，曲目身份去 total 取（见 DayEntry 注释）。
  // 注意用 `prev?.plays` 而不是先建完整对象再赋值：这里刻意不让 name/cover
  // 混进 days，否则每次播放都会把冗余字段重新写回去，精简就白做了。
  const days = store.days[dayKey] ?? {}
  days[song.key] = {
    plays: (days[song.key]?.plays ?? 0) + 1,
    seconds: days[song.key]?.seconds ?? 0,
  }
  store.days[dayKey] = days
}

function addSeconds(store: StatsStore, dayKey: string, key: string, seconds: number): void {
  const days = store.days[dayKey]
  const d = days?.[key]
  // 只改数字，保持精简结构；用展开保留旧存档可能残留的字段，便于 hydrate 时优先取用
  if (d) days[key] = { ...d, seconds: d.seconds + seconds }
  const t = store.total[key]
  if (t) store.total[key] = { ...t, seconds: t.seconds + seconds }
}

/**
 * 开始统计一首歌的演唱：首次进入时计播放次数 + 1，并开启活跃计时。
 * 同一首歌的连续播放段只计一次次数（播放中途 pause/resume 不重复计）。
 * force 为 true 表示「重新开始播放」（单曲循环重播 / 手动重播），即使仍在该歌
 * 的活跃段也再一次计数并重置计时起点。
 */
export function trackPlay(
  song: { key: string; name: string; artist: string; duration?: number; cover?: string },
  force = false,
): void {
  if (!song) return
  if (!force && active && active.key === song.key) {
    // 已在该歌的活跃段里：暂停后恢复只重新开表，绝不重复计一次播放次数
    if (active.paused) {
      active.paused = false
      active.start = Date.now()
    }
    return
  }
  active = { key: song.key, start: Date.now(), paused: false }
  const store = load()
  bump(store, dayKey(), song)
  save(store)
}

/**
 * 把 active 自 start 起的秒数结算进统计，并把 start 前移到当前时刻（保留活跃段）。
 * 供「暂停」与「结束」共用：暂停只结算、不清段；结束结算后再清段。
 */
function settleActive(): void {
  if (!active) return
  const startMs = active.start
  const elapsed = Math.max(0, (Date.now() - startMs) / 1000)
  active.start = Date.now()
  if (elapsed < 0.5) return // 忽略 <0.5s 的瞬断
  const store = load()
  addSeconds(store, dayKey(), active.key, elapsed)
  // 时段桶用**收听段真实起点**拆分，而不是当天整体归属：
  // 23:50 听到 00:10 的一段必须分别落进「昨天 23 点」和「今天 0 点」，
  // 整段记进当日会让地图在整点/午夜处明显错位（这正是「深夜」结论的依据）。
  addHours(store, startMs, elapsed)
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

/** 结束当前活跃聆听段，把墙钟时长累计进秒数。切歌/结束/出错都应调用。 */
export function stopTrack(): void {
  if (!active) return
  // 暂停期间不产生收听，其墙钟不计入：只结算未暂停的那一段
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
function addHours(store: StatsStore, startMs: number, seconds: number): void {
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
    t += take * 1000
    remain -= take
  }
}

/** 汇总到概览（秒数向上取整）。 */
export interface StatsSummary {
  todaySong: PlayStatsEntry | null
  todayPlayCount: number
  todaySeconds: number
  totalPlayCount: number
  totalSeconds: number
  topToday: PlayStatsEntry[]
  topAll: PlayStatsEntry[]
}

/** 把记录平铺成数组（total 用；那本身就是完整 Entry） */
function entriesOf(map: SongMap): PlayStatsEntry[] {
  return Object.values(map).filter((e) => e && e.key)
}

export function summarize(store: StatsStore): StatsSummary {
  // 「今日」必须走 dayEntriesOf：天记录只有 plays/seconds，
  // 曲目名与封面要从 total 补齐，否则统计页今日榜首会变成空白行
  const todayEntries = dayEntriesOf(store, dayKey()).filter((e) => e.seconds > 0 || e.plays > 0)

  const topToday = [...todayEntries]
    .sort((a, b) => b.plays - a.plays || b.seconds - a.seconds)
    .slice(0, 20)
  const topAll = entriesOf(store.total)
    .filter((e) => e.seconds > 0 || e.plays > 0)
    .sort((a, b) => b.plays - a.plays || b.seconds - a.seconds)
    .slice(0, 20)

  return {
    todaySong: topToday[0] ?? null,
    todayPlayCount: todayEntries.reduce((s, e) => s + e.plays, 0),
    todaySeconds: todayEntries.reduce((s, e) => s + e.seconds, 0),
    totalPlayCount: Object.values(store.total).reduce((s, e) => s + e.plays, 0),
    totalSeconds: Object.values(store.total).reduce((s, e) => s + e.seconds, 0),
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
    let seconds = 0
    let plays = 0
    for (const e of Object.values(store.days[k] ?? {})) {
      // 只需要两个数字：天记录精简后没有 key 字段，不能再用 `!e.key` 过滤
      if (!e) continue
      seconds += Number.isFinite(e.seconds) ? e.seconds : 0
      plays += Number.isFinite(e.plays) ? e.plays : 0
    }
    daily.push({
      day: k,
      label: `${d.getMonth() + 1}/${d.getDate()}`,
      seconds,
      plays,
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
  const artists = [...artistMap.values()]
    // 按收听时长排而不是按次数：循环一首 6 分钟的歌和连点 6 首短歌，
    // 「更爱谁」显然是前者，用次数会把「点开就切」的曲子顶上来。
    .sort((a, b) => b.seconds - a.seconds || b.plays - a.plays)
    .slice(0, 12)

  // ── 连续天数 / 覆盖天数 / 最早记录 ──
  const dayKeys = Object.keys(store.days).filter((k) => DAY_RE.test(k) && dayHasPlay(store.days[k]))
  dayKeys.sort()
  const activeDays = dayKeys.length
  const firstDay = dayKeys[0] ?? null

  let streakDays = 0
  const cursor = new Date(today)
  // 今天还没听不该立刻显示「连续 0 天」——那会让每天早上一开页就看到断签。
  if (!dayHasPlay(store.days[dayKey(cursor)])) cursor.setDate(cursor.getDate() - 1)
  // 上限 4000 天只是防脏数据造成死循环（存档被手改成超长键时）
  for (let guard = 0; guard < 4000; guard++) {
    if (!dayHasPlay(store.days[dayKey(cursor)])) break
    streakDays++
    cursor.setDate(cursor.getDate() - 1)
  }

  const totalSeconds = Object.values(store.total).reduce(
    (s, e) => s + (Number.isFinite(e?.seconds) ? e.seconds : 0),
    0,
  )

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
      map[key] = { plays: e.plays ?? 0, seconds: e.seconds ?? 0 }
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
  const map = store.days[day] ?? {}
  let seconds = 0
  let plays = 0
  for (const e of Object.values(map)) {
    if (!e) continue
    if (Number.isFinite(e.seconds)) seconds += e.seconds
    if (Number.isFinite(e.plays)) plays += e.plays
  }
  const rawHours = store.hours[day]
  return {
    day,
    seconds: Math.round(seconds),
    plays,
    songs: Object.keys(map).length,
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
export function getAllDailyRows(limitDays = 180): Array<TodayRow & { topSongs?: TopSong[] }> {
  const store = load()
  const today = dayKey()
  const days = Object.keys(store.days)
    .filter((k) => DAY_RE.test(k) && dayHasPlay(store.days[k]))
    .sort()
    .slice(-Math.max(1, limitDays))
  return days.map((d) => {
    const row = rowOf(store, d)
    // 今天额外带上曲目榜：回填是覆盖写，不带上 top_songs 会把当天已经上报的
    // 榜单冲成空，要等下一次定时上报（最多 5 分钟）才补得回来。
    // 历史天本来就没有明细，留空即可。
    return d === today ? { ...row, topSongs: getTodayTopSongs(10) } : row
  })
}

/** 当天播放次数最多的一首（后台榜单用） */
export interface TopSong {
  key: string
  name: string
  artist: string
  plays: number
  seconds: number
}

/**
 * 今日播放次数最多的前 N 首。
 *
 * 为什么只传给云端前 10 首、而不是全量曲目明细：
 * 「今天听得最多的是什么」只需要榜首和近似榜单；而按 (用户, 日期, 曲目) 存明细
 * 是每用户每天几十行、一个月几百行，免费额度会被这一张表吃掉。
 * 代价是后台看到的是「各用户前 10 的并集」，不是完整统计 —— 这一点要在后台里写明。
 */
export function getTodayTopSongs(limit = 10): TopSong[] {
  const store = load()
  const day = store.days[dayKey()]
  if (!day) return []
  const out: TopSong[] = []
  for (const key of Object.keys(day)) {
    const e = day[key]
    // 天记录精简后只有 plays/seconds，曲目名要从 total 补齐（hydrateDay）
    if (!e || !(e.plays > 0)) continue
    const h = hydrateDay(day, key, store.total)
    if (!h.name) continue
    out.push({
      key,
      name: h.name,
      artist: h.artist,
      plays: h.plays,
      seconds: Math.round(h.seconds),
    })
  }
  out.sort((a, b) => b.plays - a.plays || b.seconds - a.seconds)
  return out.slice(0, Math.max(1, limit))
}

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
