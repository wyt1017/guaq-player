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
import { moveSong, placeAfterCurrent, remapAfterInsert, remapShuffleOrder } from './queueOrder'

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
 * 批量入队（收藏页多选）：按复合主键去重后一次性追加。
 * 逐首调 addToQueue 会写 N 次 localStorage、标脏 N 次；一次选几十首时没必要。
 * @returns 实际新增数量（已在队列中的不动）
 */
export function addManyToQueue(songs: Song[]): number {
  if (songs.length === 0) return 0
  const have = new Set(playerState.queue.map((s) => keyOf(s)))
  const add: Song[] = []
  for (const s of songs) {
    const k = keyOf(s)
    if (have.has(k)) continue
    have.add(k)
    add.push(s)
  }
  if (add.length === 0) return 0
  playerState.queue = [...playerState.queue, ...add]
  saveQueue(playerState.queue)
  markDirty()
  return add.length
}

/**
 * 「下一首播放」：把 song 放到当前曲之后，下一次切歌就播它（网易云右键菜单的语义）。
 *
 * 三种情形合成一个动作：
 *  - 不在队列里 → **插到当前曲之后**（不是队尾）；
 *  - 已在队列里 → 从原位挪到当前曲之后（绝不出现两首同名歌）；
 *  - 当前曲不在队列（还没开始播放 / 幽灵态）→ 退化为追加队尾：此时「下一首」本来就是它。
 *
 * 随机模式必须同步 shuffleOrder：用户明确要求「紧接着播这首」，不能被随机序列吞掉。
 * 做法是在序列里把它提到当前曲之后（placeAfterCurrent），之后的顺序照旧 ——
 * 序列过期（长度对不上）时置空，交给引擎的 shufflePickIndex 重建，
 * 宁可退化成「随机落位」也不留一个指向错歌的序列。
 */
export function insertPlayNext(song: Song): void {
  const { queue, currentSong, mode, shuffleOrder } = playerState
  const key = keyOf(song)
  const existing = queue.findIndex((s) => keyOf(s) === key)
  const curIdx = currentSong ? queue.findIndex((s) => sameSong(s, currentSong)) : -1
  const oldLen = queue.length

  // 无当前曲且不在队列 → 追加；已在队列则不必动（开播本来就从队首开始）
  if (curIdx === -1) {
    if (existing !== -1) return
    playerState.queue = [...queue, song]
    playerState.shuffleOrder = []
    saveQueue(playerState.queue)
    markDirty()
    return
  }

  // 已经在「下一首」位置上：重复点击不该打乱任何东西（包括洗牌序）
  if (existing === curIdx + 1) return

  if (existing !== -1) {
    // 已在队列：移动到当前曲之后。beforeKey 用「当前曲的下一首」主键定位，
    // 而不是用下标 —— 摘除源元素会让目标下标前移一位（moveSong 内部已处理）
    const beforeKey = curIdx + 1 < oldLen ? keyOf(queue[curIdx + 1]) : null
    const moved = moveSong(queue, key, beforeKey)
    if (!moved) return
    playerState.queue = moved.queue
    if (mode === 'shuffle') {
      const remapped =
        shuffleOrder.length === oldLen ? remapShuffleOrder(shuffleOrder, moved.from, moved.to) : []
      const newCurIdx = currentSong ? moved.queue.findIndex((s) => sameSong(s, currentSong)) : -1
      playerState.shuffleOrder =
        remapped.length > 0 && newCurIdx !== -1
          ? (placeAfterCurrent(remapped, newCurIdx, moved.to) ?? [])
          : []
    }
  } else {
    // 新歌：插到当前曲之后（原地插入，不能绕回队尾）
    const at = curIdx + 1
    playerState.queue = [...queue.slice(0, at), song, ...queue.slice(at)]
    if (mode === 'shuffle') {
      const remapped = shuffleOrder.length === oldLen ? remapAfterInsert(shuffleOrder, at) : []
      playerState.shuffleOrder =
        remapped.length > 0 ? (placeAfterCurrent(remapped, curIdx, at) ?? []) : []
    }
  }

  saveQueue(playerState.queue)
  markDirty()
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
  // 记录删除前队列里该曲的下一首，供移除当前曲后续播。
  // 顺序播放不能取模：当前曲是最后一首时「下一首」本就不存在，
  // 绕回队首会变成「播完删掉的这首又从头开始」，与新的四档语义冲突。
  const wasNext = removingCurrent
    ? mode === 'order'
      ? queue[idx + 1]
      : queue[(idx + 1) % queue.length]
    : undefined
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
  } else if (mode === 'order') {
    // 顺序播放且已无下一首：播完当前曲就停（清空目标即「不再自动续播」）
    playerState.pendingNext = null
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
  // 记录删除前队列里当前曲的下一首，供移除当前曲后续播（顺序播放不取模，见 removeFromQueue）
  const curIdx =
    removingCurrent && currentSong ? queue.findIndex((s) => sameSong(s, currentSong)) : -1
  const wasNext =
    curIdx >= 0
      ? mode === 'order'
        ? queue[curIdx + 1]
        : queue[(curIdx + 1) % queue.length]
      : undefined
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
  } else if (mode === 'order') {
    // 顺序播放且已无下一首：播完当前曲就停
    playerState.pendingNext = null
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
