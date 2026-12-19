import { useEffect, useRef } from 'react'
import { readSpectrumBars } from '../hooks/usePlayer'
import { onDirty, playerState } from '../hooks/player/state'
import { onReducedMotionChange, prefersReducedMotion } from '../lib/a11y'

const BARS = 28

interface SpectrumProps {
  /** 柱体最大高度（px）。默认 60 给旧面板；正在播放 Hero 收窄为 22 */
  maxHeight?: number
  /** 静止态/空能量时的基座高度（px） */
  minHeight?: number
  className?: string
}

/**
 * 频谱律动条：接 usePlayer 的真实频谱数据。
 * 高度在 rAF 里直接写 DOM style，不进 React 状态，否则每帧 re-render 会拖垮帧率。
 *
 * 减少动态效果：频谱柱是全应用变化最快的动效（60fps 改 28 个元素），系统要求
 * 减少动效时停掉循环并把柱高归位到基座。
 */
export default function Spectrum({ maxHeight = 60, minHeight = 6, className }: SpectrumProps) {
  const ref = useRef<HTMLDivElement>(null)
  const maxRef = useRef(maxHeight)
  const minRef = useRef(minHeight)

  useEffect(() => {
    maxRef.current = maxHeight
    minRef.current = minHeight
  }, [maxHeight, minHeight])

  useEffect(() => {
    let raf = 0
    let reduced = prefersReducedMotion()
    // 逐柱包络（平滑）：attack 快、release 慢，峰随之跟随，回落留尾，避免过度抽动
    const levels = new Array<number>(BARS).fill(0)

    /** 把柱高统一归位到基座（停止动画时调用） */
    const flatten = () => {
      const box = ref.current
      if (!box) return
      const base = minRef.current
      const els = box.children as HTMLCollectionOf<HTMLElement>
      for (let i = 0; i < els.length; i++) els[i].style.height = `${base}px`
      levels.fill(0)
    }

    const stop = () => {
      cancelAnimationFrame(raf)
      raf = 0
      flatten()
    }

    /** 播放中要持续；未播放时等包络回落干净就收帧，不再空转。 */
    const stillAnimating = () => playerState.playing || levels.some((v) => v > 0.001)

    const tick = () => {
      if (reduced) return // 已停：不再自调度
      const box = ref.current
      if (box) {
        const els = box.children as HTMLCollectionOf<HTMLElement>
        const raw = readSpectrumBars(els.length)
        const isPlaying = raw.some((v) => v > 0.04)
        for (let i = 0; i < els.length; i++) {
          const target = isPlaying && raw[i] > 0.04 ? Math.min(1, raw[i]) : 0
          if (target > levels[i]) levels[i] = target
          else levels[i] += (target - levels[i]) * 0.12 // 释放较慢，回落自然
          if (!isPlaying) levels[i] = 0
        }
        const base = minRef.current
        const span = Math.max(0, maxRef.current - base)
        for (let i = 0; i < els.length; i++) {
          if (isPlaying && levels[i] > 0.04) {
            els[i].style.height = `${base + Math.round(span * levels[i])}px`
          } else {
            els[i].style.height = `${base}px`
          }
        }
      }
      if (!stillAnimating()) {
        raf = 0
        return
      }
      raf = requestAnimationFrame(tick)
    }

    const resumeIfPlaying = () => {
      if (!reduced && raf === 0 && stillAnimating()) raf = requestAnimationFrame(tick)
    }

    if (reduced) flatten()
    else raf = requestAnimationFrame(tick)

    const offDirty = onDirty(resumeIfPlaying)
    const off = onReducedMotionChange((v) => {
      reduced = v
      if (v) stop()
      else resumeIfPlaying()
    })

    return () => {
      off()
      offDirty()
      cancelAnimationFrame(raf)
    }
  }, [])

  return (
    <div className={`eq${className ? ` ${className}` : ''}`} ref={ref} aria-hidden="true">
      {Array.from({ length: BARS }, (_, i) => (
        <span key={i} />
      ))}
    </div>
  )
}
