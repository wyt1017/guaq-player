// 播放器「跨模块共享可变状态」的唯一落点（重构 P1 步骤 1）。
//
// 背景：usePlayer.ts 原为 1056 行的单文件，模块级 let、网络请求、音频引擎、队列/歌单
// 逻辑混在一起。拆分时 engine / queueStore / library / store 壳 需读写同一批状态，若各自
// 持有就会产生循环 import，故立这一层：
//   底层（本文件）：纯状态容器 + 脏标记桥 / 进度桥，不 import 任何播放逻辑
//   中层：engine / queueStore / library / musicApi 读写 playerState
//   上层：usePlayer.ts 作为 store 壳，订阅 markDirty / markPosition 后 emit 快照给 React
//
// P1 步骤 6~8 已完成全部状态迁移：usePlayer.ts 不再持有任何叶子变量，所有可变态均在此处。
import type { LyricLine, PlayMode, Playlist, Song } from './types'

/** 跨模块共享的播放器状态（引擎、队列、歌单、store 壳共同读写） */
export interface PlayerState {
  currentSong: Song | null
  playing: boolean
  /** 正在取源的歌曲 id（非 null 时界面显示「取源中…」） */
  loadingUrlId: number | string | null
  currentTime: number
  duration: number
  volume: number
  lyrics: LyricLine[]
  error: string
  /**
   * 自动跳歌的可见提示（非错误）。
   * 与 error 分开：自动跳过某首无源歌曲时若复用 error，会被紧接着的成功播放
   * 立刻清空，用户只看到提示一闪而过、且不知为何切歌。notice 独立保留，
   * 由引擎在若干秒后自动清除。
   */
  notice: string
  mode: PlayMode
  queue: Song[]
  favorites: Song[]
  playlists: Playlist[]
  /** 随机模式的全列表洗牌索引序列 */
  shuffleOrder: number[]
  /** 自动跳过计数：仅供调试/兼容展示，判定已改用引擎内的「已试无源」主键集合 */
  autoSkipCount: number
  /** 取源竞态序号：loadAndPlay 期间用户又点别的歌时作废过期结果 */
  loadSeq: number
  /** 删除当前曲后、待其播完才续播的目标 */
  pendingNext: Song | null
  /** 随机模式下：删除当前曲后待播完成时，从保留队列重新随机的标记 */
  pendingRandom: boolean
}

/**
 * 可变状态容器。queue / favorites / playlists / volume 的持久化初值由 store 壳在启动时
 * 经 persistence 模块载入；此处保持「无依赖」以便被任意模块 import 而不触发副作用。
 */
export const playerState: PlayerState = {
  currentSong: null,
  playing: false,
  loadingUrlId: null,
  currentTime: 0,
  duration: 0,
  volume: 0.8,
  lyrics: [],
  error: '',
  notice: '',
  mode: 'order',
  queue: [],
  favorites: [],
  playlists: [],
  shuffleOrder: [],
  autoSkipCount: 0,
  loadSeq: 0,
  pendingNext: null,
  pendingRandom: false,
}

// ── 脏标记桥 ──────────────────────────────────────────────────────
// 底层模块改完 playerState 后调用 markDirty()，store 壳注册的监听据此重建快照并
// 通知 React 订阅方（等价于现有 emit() 里的 listeners.forEach）。
// 这样底层不必 import React，也不依赖 emit 的具体实现。
export type DirtyListener = () => void

const dirtyListeners = new Set<DirtyListener>()

/** 订阅状态变更，返回退订函数（供 store 壳注册） */
export function onDirty(listener: DirtyListener): () => void {
  dirtyListeners.add(listener)
  return () => {
    dirtyListeners.delete(listener)
  }
}

/** 标记状态已变更：通知所有订阅方 */
export function markDirty(): void {
  dirtyListeners.forEach((l) => l())
}

// ── 高频进度桥 ────────────────────────────────────────────────────
// currentTime 随 timeupdate 每 250ms 跳动；若走全量快照，全部消费组件都会跟着
// 4 次/秒无差别重渲染。故单开一条轻量通道：引擎改完 playerState.currentTime 后调
// markPosition()，壳层注册的监听据此只推送 usePosition() 的订阅方，不重建快照。
export type PositionListener = () => void

const positionListeners = new Set<PositionListener>()

/** 订阅进度变更，返回退订函数（供 store 壳注册） */
export function onPosition(listener: PositionListener): () => void {
  positionListeners.add(listener)
  return () => {
    positionListeners.delete(listener)
  }
}

/** 标记播放进度已变更：仅通知进度订阅方（不触发全量快照重建） */
export function markPosition(): void {
  positionListeners.forEach((l) => l())
}
