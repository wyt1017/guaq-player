// 队列数据层（重构 P1 步骤 6）。
//
// 定位：只做「队列数组 / 续播目标」的纯数据变更 —— 直接读写 playerState.queue /
// pendingNext / pendingRandom / autoSkipCount，并落 localStorage、标脏（markDirty）。
// 本模块 **不 import 引擎、不碰 Audio**，因此不会与引擎形成循环依赖：引擎 → queueStore
// （引擎里的队列编排调用本模块），壳层 → 引擎 → queueStore。
//
// 步骤 8 起 currentSong / mode 已迁入 playerState，「续播约定」相关函数直接读取
// playerState.currentSong / playerState.mode，不再需要过渡参数。
// 引擎侧副作用（stopAudio / clearAutoDelay / loadAndPlay）由引擎在拿到返回结果后处理 ——
// 队列变空、加入即播等编排不属于纯数据层。
import { keyOf, sameSong } from './types'
import type { Song } from './types'
import { markDirty, playerState } from './state'
import { saveQueue } from './persistence'
import { moveSong, remapShuffleOrder } from './queueOrder'

/** 队列移除结果：供调用方判断是否需要停播并复位当前曲 */
export interface RemoveOutcome {
  /** 被移除的歌是否正是当前播放曲 */
  removingCurrent: boolean
  /** 移除后队列是否已空 */
  emptied: boolean
}

/**
 * 删除歌曲后修正续播目标：若待播目标恰好被删，顺延到它在删除前队列里的下一首
 * （仍存在于队列且不是当前曲）；找不到则清空，交给 ended 走常规 pickNext。
 * removedKeys 为被删歌曲的复合主键（keyOf）集合，不会错判同 id 异平台。
 */
export function revalidatePendingNext(prevQueue: Song[], removedKeys: Set<string>): void {
  const { pendingNext, currentSong } = playerState
  if (!pendingNext || !removedKeys.has(keyOf(pendingNext))) return
  const from = prevQueue.findIndex((s) => sameSong(s, pendingNext))
  if (from === -1) {
    playerState.pendingNext = null
    return
  }
  for (let k = 1; k <= prevQueue.length; k++) {
    const cand = prevQueue[(from + k) % prevQueue.length]
    if (removedKeys.has(keyOf(cand))) continue
    if (sameSong(cand, currentSong)) continue
    if (playerState.queue.some((q) => sameSong(q, cand))) {
      playerState.pendingNext = cand
      return
    }
  }
  playerState.pendingNext = null
}

/**
 * 数据层入队：按复合主键去重后追加。
 * @returns 是否真正新增（重复曲返回 false，调用方可据此决定是否触发「加入即播」）
 */
export function addToQueue(song: Song): boolean {
  if (playerState.queue.some((s) => sameSong(s, song))) return false
  playerState.queue = [...playerState.queue, song]
  saveQueue(playerState.queue)
  markDirty()
  return true
}

/**
 * 数据层移除单曲；若移除的是当前曲则按模式写续播目标（pendingNext / pendingRandom）。
 * 队列变空时清空续播目标，并把「是否需停播」交由壳层处理。
 */
export function removeFromQueue(key: string): RemoveOutcome {
  const { currentSong, mode } = playerState
  const queue = playerState.queue
  const idx = queue.findIndex((s) => keyOf(s) === key)
  if (idx === -1) return { removingCurrent: false, emptied: false }
  const removingCurrent = currentSong ? keyOf(currentSong) === key : false
  // 记录删除前队列里该曲的下一首，供移除当前曲后续播
  const wasNext = removingCurrent ? queue[(idx + 1) % queue.length] : undefined
  const prevQueue = queue
  playerState.queue = queue.filter((s) => keyOf(s) !== key)
  saveQueue(playerState.queue)
  markDirty()
  revalidatePendingNext(prevQueue, new Set([key]))
  // emptied 必须独立于 removingCurrent 判定：删掉的是非当前曲、却恰好把队列清空时，
  // 若在此处按 removingCurrent 提前 return，emptied 会恒为 false，壳层的停播分支永不触发，
  // 于是「队列已空但仍在播」——所以先判空，再按是否移除当前曲分流。
  if (playerState.queue.length === 0) {
    // 移空了：续播目标一并清空（停播与状态复位由壳层完成）
    playerState.pendingNext = null
    playerState.pendingRandom = false
    return { removingCurrent, emptied: true }
  }
  if (!removingCurrent) return { removingCurrent: false, emptied: false }
  // 按当前播放器模式决定续播目标；顺序/循环指向删除前的下一首
  if (mode === 'shuffle') {
    playerState.pendingRandom = true
    playerState.pendingNext = null
  } else if (wasNext && !sameSong(wasNext, currentSong)) {
    playerState.pendingNext = wasNext
    playerState.pendingRandom = false
  } else {
    playerState.pendingNext = playerState.queue[0]
    playerState.pendingRandom = false
  }
  return { removingCurrent: true, emptied: false }
}

/** 数据层批量移除；keys 为复合主键数组。语义同 removeFromQueue。 */
export function removeManyFromQueue(keys: string[]): RemoveOutcome {
  if (keys.length === 0) return { removingCurrent: false, emptied: false }
  const { currentSong, mode } = playerState
  const set = new Set(keys)
  const queue = playerState.queue
  const removingCurrent = currentSong ? set.has(keyOf(currentSong)) : false
  // 记录删除前队列里当前曲的下一首，供移除当前曲后续播
  const curIdx =
    removingCurrent && currentSong ? queue.findIndex((s) => sameSong(s, currentSong)) : -1
  const wasNext = curIdx >= 0 ? queue[(curIdx + 1) % queue.length] : undefined
  const prevQueue = queue
  playerState.queue = queue.filter((s) => !set.has(keyOf(s)))
  saveQueue(playerState.queue)
  markDirty()
  revalidatePendingNext(prevQueue, set)
  // 同 removeFromQueue：先判空再分流，保证「删非当前曲却清空队列」时 emptied 仍为 true
  if (playerState.queue.length === 0) {
    // 移空了：续播目标一并清空（停播与状态复位由壳层完成）
    playerState.pendingNext = null
    playerState.pendingRandom = false
    return { removingCurrent, emptied: true }
  }
  if (!removingCurrent) return { removingCurrent: false, emptied: false }
  // 按当前播放模式决定播完后的续播目标
  if (mode === 'shuffle') {
    playerState.pendingRandom = true
    playerState.pendingNext = null
  } else if (wasNext && !set.has(keyOf(wasNext))) {
    playerState.pendingNext = wasNext
    playerState.pendingRandom = false
  } else {
    playerState.pendingNext = playerState.queue[0]
    playerState.pendingRandom = false
  }
  return { removingCurrent: true, emptied: false }
}

/**
 * 数据层排序：把 key 对应的歌移动到 beforeKey 之前（null = 队尾）。
 *
 * 排序只改播放顺序，**不碰 currentSong / 播放状态**：正在播放的歌继续播，
 * 拖动它本身也不会切歌。随机模式必须重映射 shuffleOrder，否则队列下标移动后
 * 洗牌序列会指向别的歌（见 queueOrder.ts 注释）。
 */
export function moveQueueItem(key: string, beforeKey: string | null): boolean {
  const moved = moveSong(playerState.queue, key, beforeKey)
  if (!moved) return false
  playerState.queue = moved.queue
  // 洗牌序只在长度与队列一致时才可信；过期序列交给 shufflePickIndex 重建
  if (playerState.shuffleOrder.length === moved.queue.length) {
    playerState.shuffleOrder = remapShuffleOrder(playerState.shuffleOrder, moved.from, moved.to)
  }
  saveQueue(playerState.queue)
  markDirty()
  return true
}

/** 数据层清空队列：重置队列、续播目标与自动跳过计数（停播由壳层完成） */
export function clearQueue(): void {
  playerState.queue = []
  playerState.pendingNext = null
  playerState.pendingRandom = false
  playerState.autoSkipCount = 0
  saveQueue(playerState.queue)
  markDirty()
}
