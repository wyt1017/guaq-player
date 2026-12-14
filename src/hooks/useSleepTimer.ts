// 睡眠定时：到点自动暂停，并在结束前把音量线性降到 0。
//
// 为什么用模块级 store 而不是 useState：定时器一旦设定就必须跨页面存活——
// 用户在设置页设完「30 分钟后停止」后切到搜索页挑歌，定时不能因为组件卸载而消失。
// 与 useAudioQuality / useLyricPrefs 同一套模式（模块级状态 + useSyncExternalStore）。
//
// 为什么**不落 localStorage**：睡眠定时是「这一觉」的事。重启应用意味着用户已经
// 起来了，此时若还挂着一个到点暂停的定时器，纯属惊吓。刻意只存内存。
//
// 计时基准用墙钟（Date.now() 与 endsAt 比对）而不是 tick 累加：窗口最小化时
// Chromium 会节流定时器（Electron 的 backgroundThrottling 默认开启），累加会漂移，
// 表现为「设了 30 分钟，40 分钟才停」。墙钟比对不受节流影响。
import { useSyncExternalStore } from 'react'
import { getVolume, pause, setVolumeTransient } from './player/engine'

/** 结束前音量线性降到 0 的时长（秒）。与汽水音乐同口径。 */
const FADE_SECONDS = 30
/** tick 间隔。渐降 30 秒按 1Hz 走 30 步，足够平滑；窗口最小化时被节流到 1Hz 也不受影响。 */
const TICK_MS = 1000
/** 音量比较容差：浮点写入后再读回可能有极小误差，不能因此误判成「用户改过音量」 */
const VOLUME_EPSILON = 1e-6

interface SleepTimerSnapshot {
  /** 是否有定时在进行 */
  active: boolean
  /** 剩余秒数（向上取整）；未设定时为 0 */
  remaining: number
}

let endsAt: number | null = null
let timer: ReturnType<typeof setInterval> | null = null
/** 渐降开始前的音量；到点或取消时恢复它，避免把用户音量偏好留在 0 */
let restoreVolume: number | null = null
/** 上一次由渐降写入的音量，用来识别「用户自己改过音量」 */
let lastWritten: number | null = null
/** 用户在渐降期间手动调过音量：此后不再压音量（尊重用户意图），但定时继续走 */
let fadeAborted = false

let snapshot: SleepTimerSnapshot = { active: false, remaining: 0 }
const listeners = new Set<() => void>()

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function emit(): void {
  listeners.forEach((l) => l())
}

function stopTimer(): void {
  if (timer) {
    clearInterval(timer)
    timer = null
  }
}

function startTimer(): void {
  stopTimer()
  timer = setInterval(tick, TICK_MS)
}

/** 把渐降压低过的音量恢复回去（取消 / 重新设定 / 到点三条路径都要走） */
function restoreIfFaded(): void {
  if (restoreVolume !== null) setVolumeTransient(restoreVolume)
  restoreVolume = null
  lastWritten = null
  fadeAborted = false
}

function finish(): void {
  stopTimer()
  restoreIfFaded()
  endsAt = null
  snapshot = { active: false, remaining: 0 }
  emit()
  // 恢复音量之后再暂停：顺序反了的话，用户下次点播放会「进度在走但没声音」。
  pause()
}

function tick(): void {
  if (endsAt === null) return
  const remainMs = endsAt - Date.now()
  if (remainMs <= 0) {
    finish()
    return
  }
  if (remainMs <= FADE_SECONDS * 1000) {
    if (restoreVolume === null) {
      // 渐降起点：记下此刻音量。它既是斜坡的起点，也是结束后要恢复的值
      restoreVolume = getVolume()
      lastWritten = restoreVolume
    }
    const cur = getVolume()
    if (lastWritten !== null && Math.abs(cur - lastWritten) > VOLUME_EPSILON) {
      // 不是渐降写的 → 用户手动调了音量。以用户为准：停止渐降并记住这个新值，
      // 否则下一 tick 又会把它当成「还没压到位」继续往下压。
      fadeAborted = true
      restoreVolume = cur
      lastWritten = null
    } else if (!fadeAborted) {
      const next = restoreVolume * (remainMs / (FADE_SECONDS * 1000))
      setVolumeTransient(next)
      lastWritten = next
    }
  }
  const remaining = Math.ceil(remainMs / 1000)
  // 剩余秒数没变就不发通知：避免每秒无意义地重渲染设置页
  if (remaining !== snapshot.remaining || !snapshot.active) {
    snapshot = { active: true, remaining }
    emit()
  }
}

/**
 * 设定睡眠定时（分钟）。会覆盖上一次设定。
 *
 * 重新设定前必须先恢复被渐降压低的音量：否则新定时从「已经压到一半」的音量
 * 继续渐降，用户会看到音量莫名比设定前低一截。
 */
export function setSleepTimer(minutes: number): void {
  if (!Number.isFinite(minutes) || minutes <= 0) return
  restoreIfFaded()
  endsAt = Date.now() + minutes * 60_000
  snapshot = { active: true, remaining: Math.ceil(minutes * 60) }
  emit()
  startTimer()
}

/** 取消睡眠定时，并恢复被渐降压低的音量 */
export function cancelSleepTimer(): void {
  stopTimer()
  restoreIfFaded()
  endsAt = null
  snapshot = { active: false, remaining: 0 }
  emit()
}

/** 命令式读取当前定时状态（设置页之外的调用方用） */
export function getSleepTimer(): SleepTimerSnapshot {
  return snapshot
}

export function useSleepTimer(): SleepTimerSnapshot & {
  setSleepTimer: typeof setSleepTimer
  cancelSleepTimer: typeof cancelSleepTimer
} {
  const state = useSyncExternalStore(subscribe, () => snapshot)
  return { ...state, setSleepTimer, cancelSleepTimer }
}

/** 可选的预设档位（分钟）。UI 与验证脚本共用同一份，避免两处各写一套数字。 */
export const SLEEP_TIMER_PRESETS = [15, 30, 45, 60, 90] as const
