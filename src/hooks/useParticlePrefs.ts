import { useCallback, useState } from 'react'
import { scopedKey } from '../lib/accountScope'

/**
 * 粒子空间偏好：画质档位 + 三个强度倍率 + 歌词开关。
 *
 * 为什么存「倍率」而不是绝对参数：面板上的滑杆是相对默认值的倍数（0–1.5），
 * 用户拖到 1.0 就是「原样」。若直接存 waveAmp 的绝对值，将来调默认值会让
 * 所有老用户的偏好一起漂移。
 *
 * 读取时逐项校验并夹取：localStorage 里可能是旧版本、手改过的、甚至是字符串，
 * 非法值直接进 shader 会变成 NaN uniform，画面整块消失且不报错。
 */
const PREFS_KEY = 'guaq.particle'

export type ParticleQuality = 'auto' | 'high' | 'medium' | 'low'

export interface ParticlePrefs {
  /** 画质：auto 按帧时间自动降级；手动选则关闭调度 */
  quality: ParticleQuality
  /** 水波强度倍率（0–1.5） */
  waveScale: number
  /** 星空密度倍率（0–1.5） */
  starScale: number
  /** Bloom 强度倍率（0–1.5） */
  bloomScale: number
  /** 是否显示歌词层 */
  showLyrics: boolean
}

const QUALITIES: ParticleQuality[] = ['auto', 'high', 'medium', 'low']

function defaults(): ParticlePrefs {
  return {
    quality: 'auto',
    waveScale: 1,
    starScale: 1,
    bloomScale: 1,
    showLyrics: true,
  }
}

/** 数值夹取：非数字/NaN/Infinity 一律回默认值，超范围夹到边界 */
function clampNum(v: unknown, lo: number, hi: number, fallback: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback
  return Math.max(lo, Math.min(hi, v))
}

function load(): ParticlePrefs {
  const d = defaults()
  try {
    const raw = localStorage.getItem(scopedKey(PREFS_KEY))
    if (!raw) return d
    // 旧版可能残留 tilt 字段，这里忽略即可（悬停跟随已移除）
    const o = JSON.parse(raw) as Partial<ParticlePrefs>
    return {
      quality: QUALITIES.includes(o.quality as ParticleQuality)
        ? (o.quality as ParticleQuality)
        : d.quality,
      waveScale: clampNum(o.waveScale, 0, 1.5, d.waveScale),
      starScale: clampNum(o.starScale, 0, 1.5, d.starScale),
      bloomScale: clampNum(o.bloomScale, 0, 1.5, d.bloomScale),
      showLyrics: typeof o.showLyrics === 'boolean' ? o.showLyrics : d.showLyrics,
    }
  } catch {
    return d
  }
}

function persist(p: ParticlePrefs): void {
  try {
    localStorage.setItem(scopedKey(PREFS_KEY), JSON.stringify(p))
  } catch {
    /* 隐私模式等场景：仅保留内存态 */
  }
}

/** 粒子空间偏好。改动即时落 localStorage；非法值在读取时已被夹取。 */
export function useParticlePrefs() {
  const [prefs, setPrefs] = useState<ParticlePrefs>(load)

  const update = useCallback((patch: Partial<ParticlePrefs>) => {
    setPrefs((prev) => {
      const next = { ...prev, ...patch }
      persist(next)
      return next
    })
  }, [])

  return { prefs, update }
}

export const QUALITY_META: { key: ParticleQuality; label: string; hint: string }[] = [
  { key: 'auto', label: '自动', hint: '按帧时间自动降级' },
  { key: 'high', label: '高', hint: '220 网格 · 全量 Bloom' },
  { key: 'medium', label: '中', hint: '176 网格 · 4 级 Bloom' },
  { key: 'low', label: '低', hint: '132 网格 · 关 Bloom · 30fps' },
]
