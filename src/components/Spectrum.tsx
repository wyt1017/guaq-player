import { useEffect, useRef } from 'react'
import { readSpectrumBars } from '../hooks/usePlayer'

const BARS = 28

/**
 * 频谱律动条：接usePlayer 的真实频谱数据。
 * 高度在 rAF 里直接写 DOM style，不进 React 状态，否则每帧 re-render 会拖垮帧率。
 * 无播放时回落到轻微呼吸，避免静止画面显得死板。
 */
export default function Spectrum() {
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    let raf = 0
    // 逐柱包络（平滑）：attack 快、release 慢，峰随之跟随，回落留尾，避免过度抽动
    const levels = new Array<number>(BARS).fill(0)
    const tick = () => {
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
            // 完全静止：不放音乐时固定在基座高度，不播放呼吸动画，避免干扰真实律动
            els[i].style.height = `${6}px`
          }
        }
      }
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [])

  return (
    <div className="eq" ref={ref} aria-hidden="true">
      {Array.from({ length: BARS }, (_, i) => (
        <span key={i} />
      ))}
    </div>
  )
}
