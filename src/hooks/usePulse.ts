import { useEffect, useRef } from 'react'
import { readEnergy } from './usePlayer'

/**
 * 光影呼吸（P4 收尾从 App 迁出，纯搬移）：--guaq-pulse 由真实频谱能量驱动
 * （非界面演示动画），播放时整页光影随鼓点呼吸，停止播放时自然回落。
 *
 * 写入节流到 ~15Hz：该变量驱动三张 blur(70px) blob 的 scale，60fps 每帧写
 * CSS 变量会逼浏览器每帧重绘这些巨幅模糊层；15Hz + JS 侧低通平滑肉眼无差，
 * 且 rAF 在标签页隐藏时自动暂停，不写无效帧。
 */
export function usePulse() {
  const pulse = useRef(0)

  useEffect(() => {
    let raf = 0
    let last = 0
    const tick = (now: number) => {
      if (now - last >= 66) {
        last = now
        // 频谱能量是瞬时值，直接写入会让光影抖动；做低通平滑后再写 CSS 变量
        pulse.current += (readEnergy() - pulse.current) * 0.18
        document.documentElement.style.setProperty('--guaq-pulse', pulse.current.toFixed(3))
      }
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [])
}
