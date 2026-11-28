// 取源失败的广播通道（极简事件总线，不依赖 React / 播放器状态）。
//
// 为什么需要它：日推想在「某首歌播不了」时把这首从当日列表里换掉，但它拿不到
// 引擎内部的失败分支——engine.ts 属于播放链路，让它 import 日推模块会造成
// 「播放器依赖推荐」的反向依赖，也会让播放链路多背一份推荐逻辑。
//
// 所以只做一件事：引擎在失败分支 `emit` 一个事件，订阅方（日推）自己决定怎么处理。
// 订阅方出错一律吞掉——播放失败提示不能因为推荐模块的 bug 而消失。
import type { UrlFailureReason } from '../hooks/player/types'

export interface PlayFailureEvent {
  /** `source:id`（与 `keyOf` / 日推缓存同口径） */
  key: string
  name: string
  artists: string
  reason: UrlFailureReason
  at: number
}

type Listener = (e: PlayFailureEvent) => void

const listeners = new Set<Listener>()

/** 引擎侧调用：一首歌确认取不到源（已经过完整性体检） */
export function emitPlayFailure(e: PlayFailureEvent): void {
  // 复制一份再遍历：订阅方可能在回调里退订
  for (const fn of [...listeners]) {
    try {
      fn(e)
    } catch (err) {
      // 订阅方是推荐逻辑，绝不能影响播放器的提示与自动跳歌
      console.debug(`[dbg] 播放失败订阅方异常：${String(err).slice(0, 80)}`)
    }
  }
}

/** 订阅；返回退订函数 */
export function onPlayFailure(fn: Listener): () => void {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}

/** 仅供调试/自检：清空订阅（正式代码不要用） */
export function resetPlayFailureListeners(): void {
  listeners.clear()
}
