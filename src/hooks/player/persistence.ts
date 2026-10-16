// localStorage 持久化封装（重构 P1 步骤 2）。
//
// 从 usePlayer.ts 抽出：4 个 LS key、读取（含 JSON 解析与结构校验）、写入（含 try/catch）。
// 上层（store 壳 / library / queueStore）只关心「存什么」，不再重复写
// localStorage + try/catch 的样板；隐私模式（localStorage 抛错）统一在此吞掉并回退默认值。
import type { Playlist, Song } from './types'

const LS_QUEUE = 'guaq.queue'
const LS_VOLUME = 'guaq.volume'
const LS_FAVORITES = 'guaq.favorites'
const LS_PLAYLISTS = 'guaq.playlists'

/** 音量缺省值（无存档或存档非法时使用） */
const DEFAULT_VOLUME = 0.8

/** 读取一个数组存档；非 JSON / 非数组 / 隐私模式一律回退空数组 */
function loadList<T>(key: string, isValid?: (item: unknown) => boolean): T[] {
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const list = isValid ? parsed.filter(isValid) : parsed
    return list as T[]
  } catch {
    return []
  }
}

/** 写入一个存档；JSON.stringify 失败 / 隐私模式静默忽略 */
function save(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {
    /* 隐私模式等场景忽略 */
  }
}

export function loadQueue(): Song[] {
  return loadList<Song>(LS_QUEUE)
}

export function loadFavorites(): Song[] {
  return loadList<Song>(LS_FAVORITES)
}

export function loadPlaylists(): Playlist[] {
  return loadList<Playlist>(LS_PLAYLISTS, (p) => {
    const it = p as Partial<Playlist> | null
    return (
      !!it && typeof it.id === 'string' && typeof it.name === 'string' && Array.isArray(it.songs)
    )
  })
}

export function loadVolume(): number {
  try {
    const raw = localStorage.getItem(LS_VOLUME)
    // 无存档时 getItem 返回 null，Number(null) === 0 会通过下方的范围守卫，
    // 导致首启（或清空存储后）音量被读成 0 —— 界面显示「正在播放」却静音。
    // 故 null / 空串一律回退默认音量，只对真正的数字串做范围校验。
    if (raw === null || raw.trim() === '') return DEFAULT_VOLUME
    const v = Number(raw)
    return Number.isFinite(v) && v >= 0 && v <= 1 ? v : DEFAULT_VOLUME
  } catch {
    return DEFAULT_VOLUME
  }
}

export function saveQueue(queue: Song[]): void {
  save(LS_QUEUE, queue)
}

export function saveVolume(volume: number): void {
  save(LS_VOLUME, volume)
}

export function saveFavorites(favorites: Song[]): void {
  save(LS_FAVORITES, favorites)
}

export function savePlaylists(playlists: Playlist[]): void {
  save(LS_PLAYLISTS, playlists)
}
