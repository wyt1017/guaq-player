// localStorage 持久化封装（重构 P1 步骤 2）。
//
// 从 usePlayer.ts 抽出：4 个 LS key、读取（含 JSON 解析与结构校验）、写入（含 try/catch）。
// 上层（store 壳 / library / queueStore）只关心「存什么」，不再重复写
// localStorage + try/catch 的样板；隐私模式（localStorage 抛错）统一在此吞掉并回退默认值。
import type { Playlist, PlayMode, Song } from './types'
import { scopedKey } from '../../lib/accountScope'

const LS_QUEUE = 'guaq.queue'
const LS_VOLUME = 'guaq.volume'
const LS_FAVORITES = 'guaq.favorites'
const LS_PLAYLISTS = 'guaq.playlists'
const LS_MODE = 'guaq.mode'

/** 音量缺省值（无存档或存档非法时使用） */
const DEFAULT_VOLUME = 0.8

/**
 * 校验一个持久化元素是否是结构完整的 Song。
 *
 * 为什么必须做元素级校验：`loadList` 此前只保证「是 JSON、是数组」，元素本身
 * 可能是 null / 字符串 / 缺字段的对象（旧版本存档、外部篡改、写入被截断）。
 * 这类脏元素一旦进入队列/收藏，渲染层 `keyOf(song)` 会在 `song.id` 处抛
 * TypeError；由于 App 无 ErrorBoundary，整个界面直接白屏且无法自救。
 * 这里按「必须能被 keyOf/sameSong 安全消费」的最小契约校验，脏元素一律丢弃。
 */
function isSong(item: unknown): item is Song {
  const s = item as Partial<Song> | null
  return (
    !!s &&
    typeof s === 'object' &&
    (typeof s.id === 'number' || typeof s.id === 'string') &&
    typeof s.name === 'string' &&
    typeof s.artists === 'string'
  )
}

/** 读取一个数组存档；非 JSON / 非数组 / 隐私模式一律回退空数组 */
function loadList<T>(key: string, isValid?: (item: unknown) => boolean): T[] {
  try {
    // 账号分仓：同一台机器上 A 的收藏不会出现在 B 的账号里（见 lib/accountScope）
    const raw = localStorage.getItem(scopedKey(key))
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
    localStorage.setItem(scopedKey(key), JSON.stringify(value))
  } catch {
    /* 隐私模式等场景忽略 */
  }
}

export function loadQueue(): Song[] {
  return loadList<Song>(LS_QUEUE, isSong)
}

export function loadFavorites(): Song[] {
  return loadList<Song>(LS_FAVORITES, isSong)
}

export function loadPlaylists(): Playlist[] {
  return loadList<Playlist>(LS_PLAYLISTS, (p) => {
    const it = p as Partial<Playlist> | null
    return (
      !!it &&
      typeof it.id === 'string' &&
      typeof it.name === 'string' &&
      Array.isArray(it.songs) &&
      // songs 元素同样要过 Song 校验：此前只校验到 Array.isArray，
      // 歌单里的 null/缺字段元素照样会让渲染层抛错白屏。
      it.songs.every(isSong)
    )
  })
}

export function loadVolume(): number {
  try {
    const raw = localStorage.getItem(scopedKey(LS_VOLUME))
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

/**
 * 播放模式存档。旧版本不持久化模式（每次启动都回 'order'），因此不存在需要迁移的
 * 旧值；这里仍做白名单校验，防止手改存档或未来加档后残留的非法值把引擎喂进未知分支。
 */
const PLAY_MODES: PlayMode[] = ['order', 'repeat', 'shuffle', 'loop']

export function loadMode(): PlayMode {
  try {
    const raw = localStorage.getItem(scopedKey(LS_MODE))
    return PLAY_MODES.includes(raw as PlayMode) ? (raw as PlayMode) : 'order'
  } catch {
    return 'order'
  }
}

export function saveMode(mode: PlayMode): void {
  try {
    localStorage.setItem(scopedKey(LS_MODE), mode)
  } catch {
    /* 隐私模式等场景忽略 */
  }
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
