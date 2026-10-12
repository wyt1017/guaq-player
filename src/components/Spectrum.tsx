import { useEffect, useRef } from 'react'
import { readSpectrumBars } from '../hooks/usePlayer'
import { onReducedMotionChange, prefersReducedMotion } from '../lib/a11y'

const BARS = 28
/** 静止态柱高（px）：不放音乐时固定在基座，不做呼吸动画以免干扰真实律动 */
const IDLE_H = 6

/**
 * 频谱律动条：接 usePlayer 的真实频谱数据。
 * 高度在 rAF 里直接写 DOM style，不进 React 状态，否则每帧 re-render 会拖垮帧率。
 *
 * 减少动态效果：频谱柱是全应用变化最快的动效（60fps 改 28 个元素），系统要求
 * 减少动效时停掉循环并把柱高归位到基座。CSS 媒体查询只能归零 transition，
 * 拦不住这里的 JS 逐帧写入。
 */
export default function Spectrum() {
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    let raf = 0
    let reduced = prefersReducedMotion()
    // 逐柱包络（平滑）：attack 快、release 慢，峰随之跟随，回落留尾，避免过度抽动
    const levels = new Array<number>(BARS).fill(0)

    /** 把柱高统一归位到基座（停止动画时调用） */
    const flatten = () => {
      const box = ref.current
      if (!box) return
      const els = box.children as HTMLCollectionOf<HTMLElement>
      for (let i = 0; i < els.length; i++) els[i].style.height = `${IDLE_H}px`
      levels.fill(0)
    }

    const stop = () => {
      cancelAnimationFrame(raf)
      raf = 0
      flatten()
    }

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
        for (let i = 0; i < els.length; i++) {
          if (isPlaying && levels[i] > 0.04) {
            // 不加固定包络：之前乘的正弦拱在柱值近等高时主导了形状（每首歌都像同一拱桥），
            // 现在柱高完全由该频段真实能量决定。
            // 上限 60px：面板高 66px，柱顶圆点(::before)会伸出柱顶约 4px，60+4=64 不越界
            els[i].style.height = `${6 + Math.round(54 * levels[i])}px`
          } else {
            els[i].style.height = `${IDLE_H}px`
          }
        }
      }
      raf = requestAnimationFrame(tick)
    }

    if (reduced) flatten()
    else raf = requestAnimationFrame(tick)

    const off = onReducedMotionChange((v) => {
      reduced = v
      if (v) stop()
      else raf = requestAnimationFrame(tick)
    })

    return () => {
      off()
      cancelAnimationFrame(raf)
    }
  }, [])

  return (
    <div className="eq" ref={ref} aria-hidden="true">
      {Array.from({ length: BARS }, (_, i) => (
        <span key={i} />
      ))}
    </div>
  )
}
