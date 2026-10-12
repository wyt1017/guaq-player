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
