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

/** 损坏/含非法元素原始存档的兜底副本后缀（`guaq.favorites.corrupt` 等） */
const CORRUPT_SUFFIX = '.corrupt'

/**
 * 读取异常或过滤掉非法元素前，把原始字符串原样另存一份。
 *
 * 为什么需要：以前 `loadList` 解析失败直接返回 `[]`，下一次收藏/删队列就会把
 * 空数组（或只剩新加的一条）写回原 key，原始存档被**不可逆覆盖**。先留副本
 * 再继续工作，至少给人工恢复留一条后路；备份写失败不影响主流程。
 */
function backupCorrupt(storageKey: string, raw: string | null, reason: unknown): void {
  if (!raw) return
  try {
    localStorage.setItem(storageKey + CORRUPT_SUFFIX, raw)
    console.warn(`[dbg] 本地存档 ${storageKey} 读取异常，已原样备份到 .corrupt：`, reason)
  } catch {
    /* 配额不足等场景：放弃备份，不影响本次读取回退 */
  }
}

/**
 * 读取一个数组存档；非 JSON / 非数组 / 隐私模式一律回退空数组。
 * 解析失败或有元素被过滤时先把原始内容备份，避免后续 save 覆盖掉可恢复的数据。
 */
function loadList<T>(key: string, isValid?: (item: unknown) => boolean): T[] {
  const storageKey = scopedKey(key)
  let raw: string | null = null
  try {
    // 账号分仓：同一台机器上 A 的收藏不会出现在 B 的账号里（见 lib/accountScope）
    raw = localStorage.getItem(storageKey)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) {
      backupCorrupt(storageKey, raw, '存档不是数组')
      return []
    }
    if (!isValid) return parsed as T[]
    const list = parsed.filter(isValid)
    if (list.length !== parsed.length) {
      backupCorrupt(storageKey, raw, `过滤了 ${parsed.length - list.length} 个结构非法的元素`)
    }
    return list as T[]
  } catch (e) {
    backupCorrupt(storageKey, raw, e)
    return []
  }
}

/** 写失败过的 key（只告警一次，避免每次收藏都刷屏） */
const saveWarned = new Set<string>()

/** 写入一个存档；配额/隐私模式失败只告警一次（旧值原样保留，新变更不落盘） */
function save(key: string, value: unknown): void {
  const storageKey = scopedKey(key)
  try {
    localStorage.setItem(storageKey, JSON.stringify(value))
    saveWarned.delete(storageKey)
  } catch (e) {
    if (!saveWarned.has(storageKey)) {
      saveWarned.add(storageKey)
      console.warn(`[dbg] 本地存档 ${storageKey} 写入失败（可能是配额已满），本次变更未落盘:`, e)
    }
  }
}

export function loadQueue(): Song[] {
  return loadList<Song>(LS_QUEUE, isSong)
}

export function loadFavorites(): Song[] {
  return loadList<Song>(LS_FAVORITES, isSong)
}

export function loadPlaylists(): Playlist[] {
  // 校验粒度从「整张歌单」收细到「歌单骨架 + 内部单曲」：
  // 旧实现用 songs.every(isSong)，只要歌单里混进一条坏数据，整张歌单会被静默丢弃，
  // 之后任何一次保存都会把它永久删掉。现在保留歌单本身、只剔除坏单曲并备份原档。
  const rawList = loadList<unknown>(LS_PLAYLISTS)
  const out: Playlist[] = []
  let droppedSongs = 0
  let droppedLists = 0
  for (const p of rawList) {
    const it = p as Partial<Playlist> | null
    if (
      !it ||
      typeof it !== 'object' ||
      typeof it.id !== 'string' ||
      typeof it.name !== 'string' ||
      !Array.isArray(it.songs)
    ) {
      droppedLists++
      continue
    }
    const songs = it.songs.filter(isSong)
    droppedSongs += it.songs.length - songs.length
    out.push({ ...(it as Playlist), songs })
  }
  if (droppedSongs > 0 || droppedLists > 0) {
    try {
      const storageKey = scopedKey(LS_PLAYLISTS)
      backupCorrupt(
        storageKey,
        localStorage.getItem(storageKey),
        `丢弃 ${droppedLists} 张非法歌单、${droppedSongs} 条非法单曲`,
      )
    } catch {
      /* 备份失败不影响读取结果 */
    }
  }
  return out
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
