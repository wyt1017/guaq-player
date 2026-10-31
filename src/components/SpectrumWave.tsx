import { useEffect, useRef } from 'react'
import { readSpectrumBars, usePlayer } from '../hooks/usePlayer'
import { onReducedMotionChange, prefersReducedMotion } from '../lib/a11y'

/** 取样点数：越多波形越细腻，但每帧计算量线性增长；64 在视觉与开销间较平衡 */
const POINTS = 64

/**
 * 采样点复用缓冲（x/y 分开存）：draw 在 rAF 里每帧跑，原来的
 * `pts.push({x, y})` 每帧造 65 个对象字面量，纯属 GC churn。
 * px/py 是模块级 Float64Array，每帧就地覆写；只在本文件 draw 内当帧消费。
 */
const px = new Float64Array(POINTS + 1)
const py = new Float64Array(POINTS + 1)

/**
 * 频谱波形背景：把真实频谱能量画成一条平滑的流动曲线，铺在整页底部。
 *
 * 与 Spectrum.tsx（28 根柱子）的分工：那个是播放页里的「仪表」，
 * 这个是整页氛围层，走 canvas 而非 DOM——上百个点用 DOM 画会拖垮帧率。
 *
 * 性能与无障碍（照搬本项目既有约定）：
 *  · 每帧只做一次 canvas 重绘，不进 React 状态（不触发 re-render）
 *  · 主色每 ~30 帧才复查一次（换歌取色是秒级事件，无需逐帧 getComputedStyle）
 *  · prefers-reduced-motion：不启动 rAF，只画一条静止基线
 *  · 暂停后包络回落到 0 即**停止 rAF**，不留空转（此前会一直重绘）
 *
 * 循环的所有权放在**一个** effect 里（依赖 [playing]），并用闭包直接读 playing。
 * 不采用「循环自终止 + 外部 startRef 重启」的写法：那需要跨 effect 协调，
 * 一旦顺序或守卫条件出偏差就会出现「暂停能停、恢复起不来」的哑火。
 * 包络(levels)与相位(phase)放在 ref 里，使 effect 重跑时视觉状态不重置。
 */
export default function SpectrumWave() {
  const ref = useRef<HTMLCanvasElement>(null)
  // 播放状态：暂停后停止重绘，恢复播放时重新起循环
  const { playing } = usePlayer()

  // 跨 effect 轮次保留的动画状态：播放/暂停会让 effect 重跑，
  // 若把这些放进 effect 内，每次切换都会从 0 重来（波形会「跳」一下）
  const levelsRef = useRef<number[]>(new Array<number>(POINTS).fill(0))
  const phaseRef = useRef(0)
  const colorRef = useRef({ value: '#7c7dff', checkedAt: -1, frame: 0 })

  useEffect(() => {
    const canvas = ref.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    let raf = 0
    let reduced = prefersReducedMotion()
    const levels = levelsRef.current
    const colorState = colorRef.current
    // 填充渐变缓存：createLinearGradient 每帧新建也是分配 churn，
    // 且渐变只由 color / 视口尺寸决定（baseY、amp 都是 h 的派生量），按需重建即可
    let grad: CanvasGradient | null = null
    let gradColor = ''
    let gradH = -1

    /** 按设备像素比设置画布尺寸，避免高分屏发虚 */
    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      const w = canvas.clientWidth
      const h = canvas.clientHeight
      canvas.width = Math.max(1, Math.round(w * dpr))
      canvas.height = Math.max(1, Math.round(h * dpr))
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    }

    /** 读一次主色；返回兜底色表示暂时不可用 */
    const readColor = (): string => {
      const v = getComputedStyle(document.documentElement).getPropertyValue('--guaq-primary').trim()
      return v || '#7c7dff'
    }

    const draw = () => {
      const w = canvas.clientWidth
      const h = canvas.clientHeight
      if (w === 0 || h === 0) return

      const raw = reduced ? new Array<number>(POINTS).fill(0) : readSpectrumBars(POINTS)
      const active = !reduced && raw.some((v) => v > 0.04)

      for (let i = 0; i < POINTS; i++) {
        const target = active && raw[i] > 0.04 ? Math.min(1, raw[i]) : 0
        if (target > levels[i]) levels[i] = target
        else levels[i] += (target - levels[i]) * 0.1
        if (!active) levels[i] = 0
      }
      if (!reduced) phaseRef.current += 0.006
      colorState.frame++

      // 每 30 帧（约 0.5s）才复查一次主色
      if (colorState.frame - colorState.checkedAt >= 30) {
        colorState.checkedAt = colorState.frame
        colorState.value = readColor()
      }
      const color = colorState.value

      ctx.clearRect(0, 0, w, h)

      // 基线在底部 88% 处，波形向上起伏。
      // 刻意压低：太高会横穿专辑标题与控件，从「氛围层」变成「干扰层」。
      const baseY = h * 0.88
      const amp = h * 0.24
      const phase = phaseRef.current

      // 采样点先算好，填充与描边复用同一组点，避免两套循环算出不同形状
      // （px/py 是模块级复用缓冲，见文件顶部注释）
      for (let i = 0; i <= POINTS; i++) {
        const idx = Math.min(POINTS - 1, i)
        // 两端渐隐：让波形自然消失在画面边缘，而不是硬切
        const edge = Math.sin((i / POINTS) * Math.PI)
        // 叠加一层缓慢流动的正弦，让静止段也有轻微波动
        const ripple = Math.sin(phase + i * 0.28) * 0.045
        const v = Math.max(0, levels[idx] + ripple) * edge
        px[i] = (i / POINTS) * w
        py[i] = baseY - v * amp
      }

      /** 用二次贝塞尔把折线画成平滑曲线（控制点取相邻点中点） */
      const traceCurve = () => {
        ctx.moveTo(px[0], py[0])
        for (let i = 1; i <= POINTS; i++) {
          ctx.quadraticCurveTo(
            px[i - 1],
            py[i - 1],
            (px[i - 1] + px[i]) / 2,
            (py[i - 1] + py[i]) / 2,
          )
        }
        ctx.lineTo(px[POINTS], py[POINTS])
      }

      // ① 填充：曲线 → 右下 → 左下 闭合，只用于填充
      ctx.beginPath()
      traceCurve()
      ctx.lineTo(w, h)
      ctx.lineTo(0, h)
      ctx.closePath()
      if (!grad || color !== gradColor || h !== gradH) {
        gradColor = color
        gradH = h
        grad = ctx.createLinearGradient(0, baseY - amp, 0, h)
        grad.addColorStop(0, color)
        grad.addColorStop(1, 'transparent')
      }
      ctx.globalAlpha = 0.2
      ctx.fillStyle = grad
      ctx.fill()

      // ② 描边：**单独一条不闭合的路径**。
      // 若复用上面那条闭合路径来 stroke，会把底边与左右两侧竖线一起描出来，
      // 画面底部会出现一条多余的横线。
      ctx.beginPath()
      traceCurve()
      ctx.globalAlpha = 0.42
      ctx.strokeStyle = color
      ctx.lineWidth = 1.3
      ctx.stroke()
      ctx.globalAlpha = 1
    }

    /** 是否还有必要继续逐帧重绘：播放中要；暂停后等包络落净就收帧 */
    const stillAnimating = () => playing || levels.some((v) => v > 0.001)

    const loop = () => {
      draw()
      if (!stillAnimating()) {
        raf = 0
        return
      }
      raf = requestAnimationFrame(loop)
    }

    resize()
    draw()
    // 无条件起循环：暂停进入时它会把包络平滑落净再自行收帧，
    // 这样暂停瞬间波形是「落下去」而不是硬切静止
    if (!reduced && stillAnimating()) raf = requestAnimationFrame(loop)

    const onResize = () => {
      resize()
      draw()
    }
    window.addEventListener('resize', onResize)

    const off = onReducedMotionChange((v) => {
      reduced = v
      cancelAnimationFrame(raf)
      raf = 0
      if (v) {
        levels.fill(0)
        draw()
      } else if (stillAnimating()) {
        raf = requestAnimationFrame(loop)
      }
    })

    return () => {
      off()
      cancelAnimationFrame(raf)
      window.removeEventListener('resize', onResize)
    }
    // playing 进依赖：切换时重建循环并拿到正确的闭包值。
    // 包络与相位在 ref 里，故重跑不会造成视觉重置。
  }, [playing])

  return <canvas className="bg-wave" ref={ref} aria-hidden="true" />
}
