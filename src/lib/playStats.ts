// 本地听歌统计：播放次数 + 累计收听时长。
// 纯前端 localStorage 实现，无任何后端依赖。
// 数据结构：
//   - days : { [day]: { [songKey]: Entry } }  按天拆分，可算「今天/本周」
//   - total: { [songKey]: Entry }             累计总量
// Entry = { key, name, artist, plays, seconds }

export interface PlayStatsEntry {
  key: string
  name: string
  artist: string
  plays: number
  seconds: number
}

type SongMap = Record<string, PlayStatsEntry>

interface StatsStore {
  days: Record<string, SongMap>
  total: SongMap
}

const LS_STATS = 'guaq.stats'

// 正在收听的活跃时段：用于把「播放起始 → 现在」按真实墙钟累计进 seconds
let active: { key: string; start: number } | null = null

function todayKey(d = new Date()): string {
  // 用本地时区的 YYYY-MM-DD，避免 UTC 偏移让「今天」统计错位
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function load(): StatsStore {
  try {
    const raw = localStorage.getItem(LS_STATS)
    if (!raw) return { days: {}, total: {} }
    const parsed = JSON.parse(raw) as Partial<StatsStore>
    if (!parsed || typeof parsed !== 'object') return { days: {}, total: {} }
    return { days: parsed.days ?? {}, total: parsed.total ?? {} }
  } catch {
    return { days: {}, total: {} }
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
  song: { key: string; name: string; artist: string },
): void {
  const mk = (prev?: PlayStatsEntry): PlayStatsEntry => ({
    key: song.key,
    name: song.name,
    artist: song.artist,
    plays: (prev?.plays ?? 0) + 1,
    seconds: prev?.seconds ?? 0,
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
  song: { key: string; name: string; artist: string },
  force = false,
): void {
  if (!song) return
  if (!force && active && active.key === song.key) return // 已在该歌的活跃段里，不重复计数
  active = { key: song.key, start: Date.now() }
  const store = load()
  bump(store, todayKey(), song)
  save(store)
}

/** 结束当前活跃聆听段，把墙钟时长累计进秒数。切歌/暂停/结束/出错都应调用。 */
export function stopTrack(): void {
  if (!active) return
  const elapsed = Math.max(0, (Date.now() - active.start) / 1000)
  const key = active.key
  active = null
  if (elapsed < 0.5) return // 忽略 <0.5s 的瞬断
  const store = load()
  addSeconds(store, todayKey(), key, elapsed)
  save(store)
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
  const todayMap = store.days[todayKey()] ?? {}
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
