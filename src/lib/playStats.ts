// 本地听歌统计：播放次数 + 累计收听时长 + 时段分布。
// 纯前端 localStorage 实现，无任何后端依赖。
// 数据结构：
//   - days : { [day]: { [songKey]: Entry } }  按天拆分，可算「今天/本周」
//   - total: { [songKey]: Entry }             累计总量
//   - hours: { [day]: number[24] }            按小时分桶的收听秒数（时段地图的唯一来源）
// Entry = { key, name, artist, plays, seconds }
//
// 为什么 hours 不能从 days 推导：days 只存「某天某歌」的聚合秒数，
// 没有任何「这段收听发生在几点」的信息，24h×7d 的时段地图必须另存这份小时级数据。
// 代价是 hours 只对「本版本之后」的收听生效（老存档没有这份数据，无法回填）。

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

/** 时段桶：hours[YYYY-MM-DD] = 长度 24 的数组，每格是该小时内的收听秒数 */
type HourMap = Record<string, number[]>

interface StatsStore {
  days: Record<string, SongMap>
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
    const raw = localStorage.getItem(LS_STATS)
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

function save(store: StatsStore): void {
  try {
    localStorage.setItem(LS_STATS, JSON.stringify(store))
  } catch {
    /* 隐私模式等忽略 */
  }
}

function bump(
  store: StatsStore,
  dayKey: string,
  song: { key: string; name: string; artist: string; duration?: number; cover?: string },
): void {
  const mk = (prev?: PlayStatsEntry): PlayStatsEntry => ({
    key: song.key,
    name: song.name,
    artist: song.artist,
    plays: (prev?.plays ?? 0) + 1,
    seconds: prev?.seconds ?? 0,
    // 保留已有时长；本次有新值时覆盖（首次播放时拿到的最准）
    duration: song.duration ?? prev?.duration,
    // 同 duration：本次拿到封面就更新，拿不到则沿用存档里的（避免被空值抹掉）
    cover: song.cover ?? prev?.cover,
  })
  const days = store.days[dayKey] ?? {}
  days[song.key] = mk(days[song.key])
  store.days[dayKey] = days
  store.total[song.key] = mk(store.total[song.key])
}

function addSeconds(store: StatsStore, dayKey: string, key: string, seconds: number): void {
  const add = (m?: PlayStatsEntry): PlayStatsEntry | undefined => {
    if (!m) return undefined
    return { ...m, seconds: m.seconds + seconds }
  }
  const days = store.days[dayKey]
  if (days && days[key]) days[key] = add(days[key])!
  if (store.total[key]) store.total[key] = add(store.total[key])!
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

/** 把记录平铺成数组 */
function entriesOf(map: SongMap): PlayStatsEntry[] {
  return Object.values(map).filter((e) => e && e.key)
}

export function getStats(): StatsSummary {
  const store = load()
  const todayMap = store.days[dayKey()] ?? {}
  const todayEntries = entriesOf(todayMap).filter((e) => e.seconds > 0 || e.plays > 0)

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
export function getListeningMap(): ListeningMap {
  const store = load()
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
