import { useEffect, useRef } from 'react'
import { readSpectrumBars } from '../hooks/usePlayer'
import { onDirty, playerState } from '../hooks/player/state'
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

    /**
     * 是否还有必要继续逐帧重绘：播放中要（即便本帧无能量，也可能是间奏）；
     * 未播放时等包络回落干净就收帧，不再空转。
     *
     * 为什么不看 readSpectrumBars 的结果：analyser 的 getByteFrequencyData 在
     * 暂停时仍返回上一帧残留值（不自动清零），只能靠 levels 这个逐柱包络自行衰减。
     * 与 SpectrumWave 的 stillAnimating 同一套收帧思路（见其 :144-145 注释）。
     */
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
      // 收帧：未播放且包络已落净时停掉 rAF，避免空闲时 60fps 空写 28 个 DOM。
      // 播放恢复由下方对 playerState.playing 的轮询重新起循环（见 resumeIfPlaying）。
      if (!stillAnimating()) {
        raf = 0
        return
      }
      raf = requestAnimationFrame(tick)
    }

    /** 播放开始时若循环已收帧，则重新起循环 */
    const resumeIfPlaying = () => {
      if (!reduced && raf === 0 && stillAnimating()) raf = requestAnimationFrame(tick)
    }

    if (reduced) flatten()
    else raf = requestAnimationFrame(tick)

    // 收帧后没有 rAF 在跑，也就没人「发现」播放已恢复。改用事件驱动兜底：
    // engine 对 playing 的每一次写入都伴随 markDirty()（见 usePulse.ts 同款注释），
    // 订阅即可即时重启循环，替代原来的 250ms setInterval 空闲期轮询。
    // resumeIfPlaying 自带守卫，无关的 markDirty 开销只是一次布尔判断。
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
    <div className="eq" ref={ref} aria-hidden="true">
      {Array.from({ length: BARS }, (_, i) => (
        <span key={i} />
      ))}
    </div>
  )
}
