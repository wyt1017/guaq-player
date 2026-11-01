// 音质档位偏好：模块级 store + localStorage（与 useFxSettings 同一套模式）。
//
// 三档对应取源策略（见 server/music.ts 的 quality 注释）：
//   standard → 现状：官方 eapi / 酷我的 128k 先行，gdstudio 320 只作回退，取源最快
//   high     → gdstudio 320k 提到最前，128k 降为兜底（单曲约 12MB）
//   lossless → gdstudio 999（FLAC ~1600kbps，单曲 50~80MB），缓存上限依赖大文件放行
//
// 为什么单独建 store 而不并进 useFxSettings：音质改变的是「取哪份音频文件」，
// 音效改变的是「拿到音频之后怎么处理」——两者唯一交点是「都影响听感」，数据上
// 毫无交集（一个进 transport 请求参数，一个进 AudioContext 节点），硬塞一起只会
// 让 commit 相互触发无意义的重渲染。
import { useSyncExternalStore } from 'react'
import { scopedKey } from '../lib/accountScope'

export type AudioQuality = 'standard' | 'high' | 'lossless'

const KEY = 'guaq.audioQuality'
const VALID: AudioQuality[] = ['standard', 'high', 'lossless']

export const AUDIO_QUALITY_META: {
  id: AudioQuality
  label: string
  hint: string
}[] = [
  { id: 'standard', label: '标准', hint: '128k · 最快，缓存最省' },
  { id: 'high', label: '高品质', hint: '320k · 推荐，单曲约 12MB' },
  { id: 'lossless', label: '无损', hint: 'FLAC · 单曲 50~80MB，缓存消耗大' },
]

function load(): AudioQuality {
  try {
    const raw = localStorage.getItem(scopedKey(KEY))
    return VALID.includes(raw as AudioQuality) ? (raw as AudioQuality) : 'high'
  } catch {
    return 'high'
  }
}

let quality: AudioQuality = load()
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

export function setAudioQuality(q: AudioQuality): void {
  if (!VALID.includes(q) || q === quality) return
  quality = q
  try {
    localStorage.setItem(scopedKey(KEY), q)
  } catch {
    /* 隐私模式等仅保留内存态 */
  }
  emit()
}

/** 当前档位（模块级读取，供非组件调用方如 transport 直接取值） */
export function getAudioQuality(): AudioQuality {
  return quality
}

export function useAudioQuality() {
  const q = useSyncExternalStore(subscribe, () => quality)
  return { quality: q, setAudioQuality }
}
