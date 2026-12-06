// 收藏与自建歌单数据层（重构 P1 步骤 7）。
//
// 定位：只做「收藏数组 / 歌单数组」的纯数据变更 —— 读写 playerState.favorites /
// playerState.playlists，落 localStorage、标脏（markDirty）。不 import 引擎、不碰
// Audio、不依赖壳层标量状态，因此依赖方向干净：usePlayer（壳）→ library。
import { keyOf, sameSong } from './types'
import type { Playlist, Song } from './types'
import { markDirty, playerState } from './state'
import { saveFavorites, savePlaylists } from './persistence'

/** 收藏/取消收藏。传完整 Song，按「平台:编号」复合主键去重切换（兼容同 id 异平台）。 */
export function toggleFavorite(song: Song): void {
  const key = keyOf(song)
  const { favorites } = playerState
  if (favorites.some((s) => keyOf(s) === key)) {
    playerState.favorites = favorites.filter((s) => keyOf(s) !== key)
  } else {
    playerState.favorites = [...favorites, song]
  }
  saveFavorites(playerState.favorites)
  markDirty()
}

// ── 自建歌单 ──
// 「我的收藏」由 favorites 直接充当（点 ♥ 默认进收藏），自建歌单单独持久化。
// 同一首歌允许同时存在于多张歌单，与主流音乐 App 行为一致。

/** 新建歌单；名称为空返回 null。返回实例便于调用方立即选中它 */
export function createPlaylist(name: string): Playlist | null {
  const n = name.trim()
  if (!n) return null
  const pl: Playlist = {
    id: `pl_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    name: n,
    songs: [],
  }
  playerState.playlists = [...playerState.playlists, pl]
  savePlaylists(playerState.playlists)
  markDirty()
  return pl
}

/** 删除自建歌单（不影响「我的收藏」与播放队列） */
export function deletePlaylist(id: string): void {
  if (!playerState.playlists.some((p) => p.id === id)) return
  playerState.playlists = playerState.playlists.filter((p) => p.id !== id)
  savePlaylists(playerState.playlists)
  markDirty()
}

/** 重命名歌单；空名或 id 不存在则忽略 */
export function renamePlaylist(id: string, name: string): void {
  const n = name.trim()
  if (!n || !playerState.playlists.some((p) => p.id === id)) return
  playerState.playlists = playerState.playlists.map((p) => (p.id === id ? { ...p, name: n } : p))
  savePlaylists(playerState.playlists)
  markDirty()
}

/** 把歌曲加入歌单（按复合主键去重） */
export function addToPlaylist(pid: string, song: Song): void {
  const pl = playerState.playlists.find((p) => p.id === pid)
  if (!pl || pl.songs.some((s) => sameSong(s, song))) return
  playerState.playlists = playerState.playlists.map((p) =>
    p.id === pid ? { ...p, songs: [...p.songs, song] } : p,
  )
  savePlaylists(playerState.playlists)
  markDirty()
}

/** 从歌单移除歌曲 */
export function removeFromPlaylist(pid: string, songKey: string): void {
  const pl = playerState.playlists.find((p) => p.id === pid)
  if (!pl || !pl.songs.some((s) => keyOf(s) === songKey)) return
  playerState.playlists = playerState.playlists.map((p) =>
    p.id === pid ? { ...p, songs: p.songs.filter((s) => keyOf(s) !== songKey) } : p,
  )
  savePlaylists(playerState.playlists)
  markDirty()
}

// ── 批量操作（收藏页多选）──────────────────────────────────────────────
// 与单曲版语义一致：按复合主键去重，只持久化一次、标脏一次。

/** 批量加入歌单；返回实际新增数量 */
export function addManyToPlaylist(pid: string, songs: Song[]): number {
  const pl = playerState.playlists.find((p) => p.id === pid)
  if (!pl || songs.length === 0) return 0
  const have = new Set(pl.songs.map((s) => keyOf(s)))
  const add: Song[] = []
  for (const s of songs) {
    const k = keyOf(s)
    if (have.has(k)) continue
    have.add(k)
    add.push(s)
  }
  if (add.length === 0) return 0
  playerState.playlists = playerState.playlists.map((p) =>
    p.id === pid ? { ...p, songs: [...p.songs, ...add] } : p,
  )
  savePlaylists(playerState.playlists)
  markDirty()
  return add.length
}

/** 批量从「我的收藏」移除；keys 为复合主键，返回实际移除数量 */
export function removeManyFromFavorites(keys: string[]): number {
  const set = new Set(keys)
  if (set.size === 0) return 0
  const before = playerState.favorites.length
  playerState.favorites = playerState.favorites.filter((s) => !set.has(keyOf(s)))
  const removed = before - playerState.favorites.length
  if (removed > 0) {
    saveFavorites(playerState.favorites)
    markDirty()
  }
  return removed
}

/** 批量从自建歌单移除；返回实际移除数量 */
export function removeManyFromPlaylist(pid: string, keys: string[]): number {
  const pl = playerState.playlists.find((p) => p.id === pid)
  if (!pl || keys.length === 0) return 0
  const set = new Set(keys)
  const songs = pl.songs.filter((s) => !set.has(keyOf(s)))
  if (songs.length === pl.songs.length) return 0
  playerState.playlists = playerState.playlists.map((p) => (p.id === pid ? { ...p, songs } : p))
  savePlaylists(playerState.playlists)
  markDirty()
  return pl.songs.length - songs.length
}

// ── 云端恢复 ──────────────────────────────────────────────────────────
// 从 guaq_blobs 拉回来的整包并入本地。三条硬约束：
//
//  1. **只增不删**。本地已有的条目一律保留，远端只用来补齐缺失的部分。
//     用户对「不许删听歌历史」的要求同样适用于收藏：恢复操作绝不能变成
//     「用一份旧快照覆盖当前数据」。
//  2. **本地版本优先**。同一首歌本地和云端都有时，保留本地那份 ——
//     本地是正在使用的活跃数据（封面/时长可能是后补的），云端是历史快照。
//  3. **远端数据一律先清洗再入库**。云端 JSON 可能被手改过、可能是旧版本结构，
//     脏对象进了 playerState 会让收藏页渲染时抛异常。

export interface ImportResult {
  addedFavorites: number
  addedPlaylists: number
  addedSongs: number
}

/** 宽松校验：云端回来的条目只要求「能算出主键 + 有歌名」 */
function toSong(raw: unknown): Song | null {
  if (!raw || typeof raw !== 'object') return null
  const s = raw as Partial<Song>
  if (s.id === undefined || s.id === null || s.id === '') return null
  if (typeof s.name !== 'string' || !s.name.trim()) return null
  if (typeof s.source !== 'string' || !s.source) return null
  return s as Song
}

function toPlaylist(raw: unknown): Playlist | null {
  if (!raw || typeof raw !== 'object') return null
  const p = raw as Partial<Playlist>
  if (typeof p.id !== 'string' || !p.id) return null
  if (typeof p.name !== 'string' || !p.name.trim()) return null
  const songs = Array.isArray(p.songs)
    ? p.songs.map(toSong).filter((s): s is Song => s !== null)
    : []
  return { id: p.id, name: p.name, songs }
}

/**
 * 把云端备份并入本地收藏与歌单（并集，不覆盖、不删除）。
 * @returns 本次实际新增的数量，供界面提示「恢复了多少」
 */
export function importLibrary(remote: { favorites?: unknown; playlists?: unknown }): ImportResult {
  let addedFavorites = 0
  let addedPlaylists = 0
  let addedSongs = 0

  // ── 收藏：按复合主键补缺失 ──
  const remoteFavs = Array.isArray(remote.favorites)
    ? remote.favorites.map(toSong).filter((s): s is Song => s !== null)
    : []
  if (remoteFavs.length) {
    const have = new Set(playerState.favorites.map((s) => keyOf(s)))
    const added: Song[] = []
    for (const s of remoteFavs) {
      const k = keyOf(s)
      if (have.has(k)) continue
      have.add(k)
      added.push(s)
    }
    if (added.length) {
      playerState.favorites = [...playerState.favorites, ...added]
      saveFavorites(playerState.favorites)
      addedFavorites = added.length
    }
  }

  // ── 歌单：同 id 的合并歌曲，本地没有的整张加入 ──
  const remotePls = Array.isArray(remote.playlists)
    ? remote.playlists.map(toPlaylist).filter((p): p is Playlist => p !== null)
    : []
  if (remotePls.length) {
    const next = [...playerState.playlists]
    for (const rp of remotePls) {
      const idx = next.findIndex((p) => p.id === rp.id)
      if (idx < 0) {
        // 远端整张歌单本地没有：直接加入（哪怕里面只有一首歌）
        next.push(rp)
        addedPlaylists++
        addedSongs += rp.songs.length
        continue
      }
      const local = next[idx]
      const have = new Set(local.songs.map((s) => keyOf(s)))
      const add = rp.songs.filter((s) => !have.has(keyOf(s)))
      if (add.length) {
        next[idx] = { ...local, songs: [...local.songs, ...add] }
        addedSongs += add.length
      }
    }
    if (addedPlaylists || addedSongs) {
      playerState.playlists = next
      savePlaylists(playerState.playlists)
    }
  }

  if (addedFavorites || addedPlaylists || addedSongs) markDirty()
  return { addedFavorites, addedPlaylists, addedSongs }
}
