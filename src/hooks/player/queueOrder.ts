// 队列排序的纯函数（不碰 playerState / 引擎 / localStorage，便于单独做回归）。
//
// 为什么单独拆出来：拖拽排序最容易出的错不是「拖不动」，而是排序后
//   ① 正在播放的那首被换掉 / 播放被打断；
//   ② 随机模式的 shuffleOrder 存的是「数组下标」，队列一动，下标就指向别的歌，
//      下一曲开始乱跳或重复；
//   ③ 删除 / 拖到自身上 / 目标已消失时把一首歌复制或丢掉。
// 这些都不会抛异常，只会在真机上表现为「顺序不对」，所以把数组变更与
// shuffleOrder 的重映射都收敛到这里，用脚本把语义钉死。
import { keyOf } from './types'
import type { Song } from './types'

export interface QueueMove {
  /** 新队列（原数组不被修改） */
  queue: Song[]
  /** 移动前所在下标 */
  from: number
  /** 移动后的最终下标 */
  to: number
}

/**
 * 把 key 对应的歌移动到 beforeKey 之前；beforeKey 为 null 表示移到队尾。
 *
 * 用「目标曲主键」而不是目标下标：拖拽期间队列可能被自动跳歌/入队改变，
 * 下标会漂移，主键不会。目标已不在队列时返回 null（调用方按无操作处理），
 * 绝不把歌移动到队尾来「兜底」——那会变成用户没要求的排序。
 */
export function moveSong(queue: Song[], key: string, beforeKey: string | null): QueueMove | null {
  const from = queue.findIndex((s) => keyOf(s) === key)
  if (from === -1) return null

  let insertAt = queue.length
  if (beforeKey !== null) {
    insertAt = queue.findIndex((s) => keyOf(s) === beforeKey)
    if (insertAt === -1) return null
  }
  // 先摘除再插入：源在目标之前时，摘除会让目标整体前移一位
  if (from < insertAt) insertAt--
  if (insertAt === from) return null

  const next = [...queue]
  const [moved] = next.splice(from, 1)
  next.splice(insertAt, 0, moved)
  return { queue: next, from, to: insertAt }
}

/**
 * 按队列的一次移动重映射 shuffleOrder（元素是队列下标）。
 *
 * 语义：**随机模式的播放序列保持不变**。用户在队列里拖动只是整理视觉顺序，
 * 不应该让「下一曲」突然换成另一首。做法是把旧序列里的每个队列下标按同一次
 * 移动换算到新下标，于是序列对应的歌曲顺序原样保留。
 */
export function remapShuffleOrder(order: number[], from: number, to: number): number[] {
  if (from === to) return order
  return order.map((idx) => {
    if (idx === from) return to
    if (from < to) return idx > from && idx <= to ? idx - 1 : idx
    return idx >= to && idx < from ? idx + 1 : idx
  })
}

/**
 * 队列**插入**一个元素后的洗牌序重映射：新元素插在下标 `at` 处，
 * 因此旧序列里所有 `>= at` 的下标都要 +1，序列对应的歌曲顺序保持不变。
 *
 * 为什么必须做：shuffleOrder 存的是「队列下标」。队列一插入，后面所有歌的下标
 * 都后移一位；不重映射的话随机模式「下一首」会指向前一首歌的下下首，
 * 表现为跳歌 / 重复（与 moveSong 的坑同源）。
 */
export function remapAfterInsert(order: number[], at: number): number[] {
  return order.map((idx) => (idx >= at ? idx + 1 : idx))
}

/**
 * 把 `idx` 提到「当前曲之后」（随机模式下的「下一首播放」）。
 *
 * 语义：用户明确要求「这首紧接着播」，所以随机模式也不能任它随机落位 ——
 * 序列变成 [.., curIdx, idx, ..]，当前的下一首恰好是这个，之后仍按原序列继续。
 * `curIdx` 不在序列里（序列过期）时返回 null，调用方按「序列作废、等引擎重建」处理。
 */
export function placeAfterCurrent(order: number[], curIdx: number, idx: number): number[] | null {
  if (idx === curIdx) return null
  const pos = order.indexOf(curIdx)
  if (pos === -1) return null
  const without = order.filter((i) => i !== idx)
  const curPos = without.indexOf(curIdx)
  return [...without.slice(0, curPos + 1), idx, ...without.slice(curPos + 1)]
}
