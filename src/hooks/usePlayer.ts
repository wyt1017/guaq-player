// 播放器 store 壳（重构 P1 步骤 9 终态）。
//
// 定位：只做「把 playerState 桥接给 React」这一件事 —— 订阅脏标记重建快照、
// 单开一条进度通道、对外重导出业务符号与动作。**不持有任何播放状态、不写任何
// 播放逻辑**；全部实现分居 player/ 各模块：
//
//   底层  state.ts        纯状态容器 + 脏标记桥 / 进度桥（零业务依赖）
//   中层  persistence.ts  localStorage 读写
//         transport.ts    网络传输（双通道：桌面 IPC / Web 同源代理）
//         types.ts        共享类型与 keyOf/sameSong
//         lyric.ts        LRC 解析 + 歌词拉取
//         analyser.ts     频谱图（AudioContext 独占持有）
//         queueStore.ts   队列数据层
//         library.ts      收藏 / 歌单数据层
//         musicApi.ts     音乐领域 API（搜索 / 榜单 / 取源）
//   上层  engine.ts       播放引擎（播放控制 + 取源编排 + 队列编排）
//         usePlayer.ts    本文件（store 壳）
//
// 依赖方向恒为：壳层 → engine → { queueStore, state, musicApi, lyric, analyser, persistence }
// engine 不 import React、不 import 本文件，故无循环依赖。
//
// 两条通道的分工（性能关键）：
//   markDirty()    低频状态变化（切歌/暂停/队列增删）→ 重建快照 → 全部消费组件
//   markPosition() 高频进度 tick（250ms 一次）→ 只推 usePosition() 订阅方，不重建快照
import { useSyncExternalStore } from 'react'
import { onDirty, onPosition, playerState } from './player/state'
import { loadFavorites, loadMode, loadPlaylists, loadQueue, loadVolume } from './player/persistence'
import { readEnergy, readSpectrumBars } from './player/analyser'
import * as engine from './player/engine'
import * as library from './player/library'
import { fetchToplistSongs, fetchToplists, searchSongs } from '../lib/musicApi'

// ── 对外符号重导出：全部组件的 import 路径与符号名保持不变 ──
export {
  keyOf,
  sameSong,
  normalizeTitle,
  isNonVocalTitle,
  SOURCE_LABEL,
  SOURCE_LIST,
} from './player/types'
export type { LyricLine, MusicSource, PlayMode, Playlist, Song, Toplist } from './player/types'
export { readEnergy, readSpectrumBars }

/** 秒 → m:ss。非法/缺失/非有限值（如流媒体 metadata 未就绪时的 Infinity）回退 0:00 */
export function formatTime(sec: number | undefined): string {
  // Number.isFinite 同时挡住 NaN / ±Infinity：仅 isNaN(Infinity) 为 false，
  // 会让 `Math.floor(Infinity % 60)` 输出 "Infinity:NaN"。
  if (sec === undefined || !Number.isFinite(sec)) return '0:00'
  const m = Math.floor(sec / 60)
  const s = Math.floor(sec % 60)
  return `${m}:${s.toString().padStart(2, '0')}`
}

// ── 持久化初值：必须在首个快照之前灌入 playerState ──
// 顺序颠倒会让首帧渲染拿到空队列 / 默认音量，随后被下一次 emit 覆盖，
// 表现为「启动瞬间队列闪空」。
playerState.queue = loadQueue()
playerState.favorites = loadFavorites()
playerState.playlists = loadPlaylists()
playerState.volume = loadVolume()
playerState.mode = loadMode()

/**
 * 快照刻意**不含 currentTime**：进度走独立通道，不进快照。
 * 这样即使 markPosition() 高频触发也不会重建快照，消费组件不跟着 250ms 重渲。
 * 需要进度的组件请用 usePosition()。
 */
interface Snapshot {
  currentSong: (typeof playerState)['currentSong']
  playing: boolean
  loadingUrlId: number | string | null
  duration: number
  volume: number
  lyrics: (typeof playerState)['lyrics']
  error: string
  notice: string
  queue: (typeof playerState)['queue']
  mode: (typeof playerState)['mode']
  favorites: (typeof playerState)['favorites']
  playlists: (typeof playerState)['playlists']
}

function makeSnapshot(): Snapshot {
  return {
    currentSong: playerState.currentSong,
    playing: playerState.playing,
    loadingUrlId: playerState.loadingUrlId,
    duration: playerState.duration,
    volume: playerState.volume,
    lyrics: playerState.lyrics,
    error: playerState.error,
    notice: playerState.notice,
    queue: playerState.queue,
    mode: playerState.mode,
    favorites: playerState.favorites,
    playlists: playerState.playlists,
  }
}

let snapshot: Snapshot = makeSnapshot()

const listeners = new Set<() => void>()

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function getSnapshot(): Snapshot {
  return snapshot
}

// ── 进度通道（独立于快照） ──
// usePosition 的订阅方只有 NowPlaying（进度条/歌词高亮）与 DesktopLyricBridge；
// 其余组件不订阅，故 250ms 高频 tick 不会波及它们。
let positionSnapshot = playerState.currentTime

const positionListeners = new Set<() => void>()

function subscribePosition(listener: () => void): () => void {
  positionListeners.add(listener)
  return () => {
    positionListeners.delete(listener)
  }
}

function getPositionSnapshot(): number {
  return positionSnapshot
}

/**
 * 命令式读最新进度。供全局快捷键在 keydown 里取当前播放位置——
 * 若改用闭包里的值会拿到挂载时的过期值，导致「←→ 从 0 秒开始跳」。
 */
export function getPosition(): number {
  return playerState.currentTime
}

/** 订阅播放进度（秒）。高频通道，只在需要跟帧刷新的组件里使用。 */
export function usePosition(): number {
  return useSyncExternalStore(subscribePosition, getPositionSnapshot)
}

/** 低频状态变化：重建快照 + 通知进度订阅方 */
function emit(): void {
  snapshot = makeSnapshot()
  // 安全网：任何 markDirty 都顺带同步进度快照。引擎里 currentTime 的写入点若漏调
  // markPosition()，这里也能兜住，不会出现「状态已变但进度条不动」。
  positionSnapshot = playerState.currentTime
  listeners.forEach((l) => l())
  positionListeners.forEach((l) => l())
}

/** 高频进度 tick：只更新进度快照，不重建全量快照 */
function emitPosition(): void {
  positionSnapshot = playerState.currentTime
  positionListeners.forEach((l) => l())
}

// 模块级注册（只执行一次）。不放进 useEffect：StrictMode 下 effect 双执行，
// 顺序出错会出现双份 listener → 每次标脏触发两次渲染。
onDirty(emit)
onPosition(emitPosition)

/**
 * 播放器 store 壳。返回「快照 + 全部动作」：
 * 动作直接展开 engine / library，故此处无需逐个列举，
 * 新增动作只要在对应模块 export 即自动可用（避免漏加导出这类问题）。
 */
export function usePlayer() {
  const state = useSyncExternalStore(subscribe, getSnapshot)

  return {
    ...state,
    ...engine,
    ...library,
    searchSongs,
    fetchToplists,
    fetchToplistSongs,
  }
}
