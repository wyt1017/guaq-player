// 歌曲间淡入淡出时长偏好：模块级 store + localStorage（与 useAudioQuality 同一套模式）。
//
// 口径：0 = 关闭（默认，保持现有行为完全不变）；>0 = 旧歌在最后这段时间内线性降到 0，
// 换源后新歌用同样的时长升回满音量。
//
// ⚠️ 这**不是真正的交叉淡化**。AGENTS.md 第 1 节第 5 条写明：两个 MediaElementSource
// 都接在同一条 fxChain 上，没有 per-deck 增益，因此两路无法各自调音量——真 crossfade
// 会变成两路叠加。这里实现的是「淡出到 0 → 换源 → 淡入」，中间有一小段低音量过渡。
// 这是当前架构下唯一安全的做法（engine.ts 的高品质热切同样受此约束）。
//
// 为什么默认关：开启后会吃掉当前曲最后 N 秒的声音，若续播失败（下一首无源 → 自动跳歌），
// 用户会经历「最后 N 秒没声音然后跳歌」。默认关 = 零行为变化，回归面最小。
import { useSyncExternalStore } from 'react'
import { scopedKey } from '../lib/accountScope'

const KEY = 'guaq.crossfade'
export const CROSSFADE_MIN = 0
export const CROSSFADE_MAX = 8

function load(): number {
  try {
    const raw = localStorage.getItem(scopedKey(KEY))
    if (raw === null) return 0
    const v = Number(raw)
    // 非有限值 / 越界一律回默认 0：存档可能被手改或来自未来版本
    if (!Number.isFinite(v) || v < CROSSFADE_MIN || v > CROSSFADE_MAX) return 0
    return v
  } catch {
    return 0
  }
}

let seconds = load()
const listeners = new Set<() => void>()

function subscribe(l: () => void): () => void {
  listeners.add(l)
  return () => {
    listeners.delete(l)
  }
}

function emit(): void {
  listeners.forEach((l) => l())
}

export function setCrossfade(v: number): void {
  if (!Number.isFinite(v)) return
  const clamped = Math.min(CROSSFADE_MAX, Math.max(CROSSFADE_MIN, v))
  if (clamped === seconds) return
  seconds = clamped
  try {
    localStorage.setItem(scopedKey(KEY), String(clamped))
  } catch {
    /* 隐私模式等仅保留内存态 */
  }
  emit()
}

/** 当前淡入淡出时长（秒）。模块级读取，供 engine 这类非组件调用方直接取值。 */
export function getCrossfade(): number {
  return seconds
}

export function useCrossfade(): { seconds: number; setCrossfade: typeof setCrossfade } {
  const s = useSyncExternalStore(subscribe, () => seconds)
  return { seconds: s, setCrossfade }
}
