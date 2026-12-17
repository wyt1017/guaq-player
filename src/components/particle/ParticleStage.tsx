/**
 * 粒子空间舞台：canvas 生命周期 + rAF + 音频读取 + 姿态分发。
 *
 * 这里是整个视图里**唯一**驱动 yaw/pitch 的地方：每帧步进一次弹簧阻尼，
 * 然后把同一帧的同一个数分发给两个消费方 —— WebGL 的 uModel 矩阵，和歌词容器的
 * CSS 变量 `--ps-yaw` / `--ps-pitch`。零相位差就是这么来的（见 §6.12）。
 *
 * 三条必须守住的规则：
 *  · **卸载时一定 dispose**：WebGL 资源不会自动回收，反复进出会把显存吃干净；
 *  · **异步加载用 token 丢弃过期结果**：快速切歌时先发的请求可能后到，不加 token 会
 *    出现「封面已经换了两首，点云却退回上一首」；
 *  · **暂停时按 dt 衰减音频特征**，不要直接塞 0 —— 瞬间归零会让画面「啪」地静止。
 */
import { useEffect, useRef, type RefObject } from 'react'
import { readAudioFrame } from '../../hooks/player/analyser'
import { onReducedMotionChange, prefersReducedMotion } from '../../lib/a11y'
import { coverUrl } from '../../lib/mediaUrl'
import { buildCoverCloud, buildFallbackCloud } from '../../lib/particle/coverPoints'
import {
  applyInertia,
  createPose,
  DEG,
  dragPose,
  kickPose,
  resetPose,
  stepPose,
  trackFling,
} from '../../lib/particle/pose'
import { ParticleRenderer } from '../../lib/particle/renderer'
import {
  DEFAULT_PARAMS,
  CLOUD_FLOATS,
  type CoverCloud,
  type ParticleAudio,
  type ParticleParams,
} from '../../lib/particle/types'

/** 默认采样网格边长（high 档）。画质档位由调用方经 grid prop 传入 */
const DEFAULT_GRID = 220

/** 设备像素比上限：4K 屏上不封顶会让填充率翻四倍，48k 点直接掉帧 */
const DPR_CAP = 1.5

/** 滚轮缩放范围（倍率）。1 = 默认相机距离；0.55 约等于拉远到 27 世界单位，1.8 约等于推近到 8.3 */
const ZOOM_MIN = 0.55
const ZOOM_MAX = 1.8

/**
 * 拖拽启动阈值（px）。
 * 按下后位移超过这个值才算「拖动」并切到 free 模式；否则视为单击。
 * 没有这道阈值时，随手点一下画布也会被当成拖动，把封面碰歪。
 */
const DRAG_THRESHOLD = 4

/**
 * 换歌/换画质的轻量入口：只重建点云并重新上传，绝不触碰 GL 管线
 * （program / FBO / 星空 VBO 都是一次性建的，见主 effect 里的 reload 注释）。
 */
interface StageHandle {
  reload(cover: string | undefined, primary: string, accent: string, grid: number): void
}

interface ParticleStageProps {
  /**
   * 封面原始地址（网易云/腾讯的 CDN 直链）。
   * 组件内部会经 `coverUrl()` 转成 guaq-media:// 代理地址 —— 必须是代理地址才能
   * `getImageData`：CDN 不带 CORS 头，直接画进 canvas 再取像素会抛 SecurityError。
   */
  cover?: string
  /** 兜底点云的两个端点色；M3 会改成从 useCoverPalette 传入 */
  primary?: string
  accent?: string
  className?: string
  /**
   * 歌词容器。每帧把**同一份** yaw/pitch 写进它的 `--ps-yaw` / `--ps-pitch`，
   * 与 WebGL 的 uModel 矩阵同帧同源（docs/粒子空间方案.md §6.12）。
   * 传 null/undefined 时跳过（此时只有点云会倾斜）。
   */
  lyricRef?: RefObject<HTMLElement | null>
  /** 渲染参数。变化时只 setParams，不重建 GL 资源 */
  params?: ParticleParams
  /** 采样网格边长。变化只重建点云并重传（画质档位切换），GL 管线不受影响 */
  grid?: number
}

export default function ParticleStage({
  cover,
  primary = '#3b4a8f',
  accent = '#101528',
  className,
  lyricRef,
  params = DEFAULT_PARAMS,
  grid = DEFAULT_GRID,
}: ParticleStageProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const stageRef = useRef<StageHandle | null>(null)
  const paramsRef = useRef(params)
  // 渲染期间不能写 ref，放到 effect 里同步（React 的规则）
  useEffect(() => {
    paramsRef.current = params
  })

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return

    // 初始化失败（WebGL2 不可用等）不抛到 React 树外，只记录并保持黑底，
    // 播放本身不受影响。M4 会在这里换成静态海报组件。
    let renderer: ParticleRenderer
    try {
      renderer = new ParticleRenderer(canvas)
    } catch (err) {
      console.warn('[dbg] 粒子渲染器初始化失败，本视图降级为空:', err)
      return
    }

    // 参数走 ref 而不是 effect 依赖：滑块拖动时只 setParams，
    // 绝不能重启整个 effect（那会 dispose 掉 GL 资源、重建 48k 点云）
    renderer.setParams(paramsRef.current)

    // 姿态：整个视图只有这一份 yaw/pitch（M3 会把同一帧的值再写给歌词的 CSS 变量）
    const pose = createPose()
    // 「变化超过 0.01° 才写」的节流哨兵。初值必须是有限数：用 NaN 的话
    // `Math.abs(x - NaN) > 0.01` 恒为 false，变量永远写不进去、歌词完全不动。
    let lastCssYaw = -9999
    let lastCssPitch = -9999

    // 音频特征缓存。readAudioFrame 在暂停时返回 null，这里按 dt 衰减到 0，
    // 而不是直接塞全 0 —— 瞬间归零会让画面「啪」地静止，观感很硬。
    const audio: ParticleAudio = { low: 0, mid: 0, high: 0, rms: 0, onset: 0 }

    // ── 交互状态 ──
    // 只有拖拽会改角度（悬停跟随已按需求移除，鼠标移动不再让封面倾斜）。
    //  · idle —— 弹簧归位（默认 / 双击回正后 / 切歌 kick 弹回）
    //  · free —— 拖拽中 / 松手后的惯性滑行，停在被甩到的地方
    let mode: 'idle' | 'free' = 'idle'
    const zoom = { cur: 1, target: 1 }
    const drag = {
      active: false,
      moved: false,
      startX: 0,
      startY: 0,
      lastX: 0,
      lastY: 0,
      lastAt: 0,
    }

    // 拖拽旋转。用 pointer 事件 + setPointerCapture：拖出画布/窗口也不断线
    const onPointerDown = (e: PointerEvent) => {
      if (e.button !== 0) return
      drag.active = true
      drag.moved = false
      drag.startX = e.clientX
      drag.startY = e.clientY
      drag.lastX = e.clientX
      drag.lastY = e.clientY
      drag.lastAt = performance.now()
      // 注意：这里**不**切到 free —— 单击不算拖动，等位移超过阈值再切。
      pose.vy = 0
      pose.vp = 0
      try {
        canvas.setPointerCapture(e.pointerId)
      } catch {
        /* 某些环境下会抛（元素未连接等），不影响后续移动 */
      }
    }

    const onPointerMove = (e: PointerEvent) => {
      if (!drag.active) return
      const now = performance.now()
      const dt = (now - drag.lastAt) / 1000

      if (!drag.moved) {
        // 还没超过阈值：只更新时间戳，不旋转
        if (Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) < DRAG_THRESHOLD) {
          drag.lastAt = now
          return
        }
        // 越过阈值 —— 从这一刻起才算拖动
        drag.moved = true
        mode = 'free'
        // 从按下点起算，把阈值内的这点位移也补上，手感才连续
        drag.lastX = drag.startX
        drag.lastY = drag.startY
      }

      const dx = e.clientX - drag.lastX
      const dy = e.clientY - drag.lastY
      drag.lastX = e.clientX
      drag.lastY = e.clientY
      drag.lastAt = now
      const y0 = pose.yaw
      const p0 = pose.pitch
      dragPose(pose, dx, dy, paramsRef.current.yawMax, paramsRef.current.pitchMax)
      // 把这一帧的实际角变化记成角速度，松手后就是惯性
      trackFling(pose, pose.yaw - y0, pose.pitch - p0, dt)
      // 缩帧态下没有常驻 rAF：每次拖动都要主动要一帧，否则画面不动
      schedule()
    }

    const onPointerUp = (e: PointerEvent) => {
      if (!drag.active) return
      drag.active = false
      // 单击（moved=false）不改 mode；真正拖动过才停留在 free
      drag.moved = false
      try {
        canvas.releasePointerCapture(e.pointerId)
      } catch {
        /* ignore */
      }
    }

    // 滚轮缩放：指数步进，手感比线性加减均匀（大 delta 时不会一步跳到底）
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const next = zoom.target * Math.exp(-e.deltaY * 0.0015)
      zoom.target = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, next))
      schedule()
    }

    // 双击回正：角度、速度、缩放一起复位，并回到 idle
    const onDblClick = () => {
      resetPose(pose)
      zoom.target = 1
      mode = 'idle'
      schedule()
    }

    window.addEventListener('pointermove', onPointerMove)
    window.addEventListener('pointerup', onPointerUp)
    window.addEventListener('pointercancel', onPointerUp)
    canvas.addEventListener('pointerdown', onPointerDown)
    canvas.addEventListener('wheel', onWheel, { passive: false })
    canvas.addEventListener('dblclick', onDblClick)

    let raf = 0
    let lastParams: ParticleParams | null = null
    let lastZoom = 1
    let last = performance.now()
    let visTime = 0
    let cancelled = false
    let token = 0
    // 「减少动态效果」：WebGL 这条 rAF 是 CSS 的 @media 管不到的一类动效
    // （实测 3 秒 180 帧，即使系统已开启减弱动效）。开启时改为**按需渲染**：
    // 拖拽 / 缩放 / 双击回正 / 切歌 / 尺寸变化各画一帧，空闲时彻底不占帧。
    let reduced = prefersReducedMotion()

    /**
     * 请求「再画一帧」。缩帧态（reduced）下由交互事件调用，保证拖拽/缩放仍有反馈；
     * 正常态下不额外调度（loop 自己会续帧），这里只是保证 raf 不重复排队。
     * 注意 loop 是下面才定义的 const：本函数只能在其初始化之后被调用
     * （首次尺寸计算因此走 applySize(false)，由紧随 loop 的 schedule() 负责首帧）。
     */
    function schedule() {
      if (cancelled || raf !== 0) return
      raf = requestAnimationFrame(loop)
    }

    const applySize = (repaint = true) => {
      const dpr = Math.min(window.devicePixelRatio || 1, DPR_CAP)
      // clientWidth 在 display:none 或尚未布局时是 0，兜底成 1 避免建 0×0 的 FBO
      const cssH = canvas.clientHeight || 1
      renderer.resize(canvas.clientWidth || 1, cssH, dpr)
      // CSS perspective 必须与 WebGL 相机同源：perspective = 视口高 / (2·tan(fov/2))。
      // 只有对齐了这个值，DOM 歌词每转一度产生的透视畸变才和点云一致，
      // 两块才会被看成「一块空间」而不是「一块平面加一块平面」。
      // 用 **CSS 像素**（clientHeight），不能用 canvas.height（那是设备像素，DPR≠1 时差一倍）。
      const persp = cssH / (2 * Math.tan((paramsRef.current.fov * Math.PI) / 360))
      document.documentElement.style.setProperty('--ps-persp', persp.toFixed(1) + 'px')
      // 缩帧态下尺寸变化（窗口缩放/进入分屏）不会自动重绘，这里补一帧。
      // 首次调用时 loop 还没定义（TDZ），由调用方传 repaint=false 跳过。
      if (repaint) schedule()
    }
    applySize(false)
    const ro = new ResizeObserver(() => applySize())
    ro.observe(canvas)

    // ── 封面点云：reload 轻量路径 ──
    // cover/primary/accent 每切一首歌都变（primary/accent 来自封面取色），所以它们
    // **不在**本 effect 的依赖里 —— 否则每首歌都要 dispose 整条 GL 管线（8 个 program
    // 重编译 + 12 张 FBO 重建 + 星空 VBO 重传）。换歌只走 reload：重建点云 →
    // setCloud 重传，GL 资源一字不动。最新值由下方的小 effect 传入。
    let coverSeq = 0
    let hasInitialCloud = false
    // 兜底云按 primary|accent|grid|coverSize 缓存。颜色每首歌都变，不设上限会
    // 无限涨（colorEngine 的 cache Map 就是前车之鉴），这里 FIFO 上限 4 条。
    const fallbackCache = new Map<string, CoverCloud>()
    // 顶点缓冲复用：仅供封面点云路径（上传 GPU——bufferData 拷贝——后即弃，安全复用）；
    // 兜底云会被缓存长期持有，不能共用 scratch，否则下次构建会把缓存条目原地写花。
    let scratch: Float32Array | null = null
    const getFallback = (p: string, a: string, g: number, size: number): CoverCloud => {
      const key = `${p}|${a}|${g}|${size}`
      const hit = fallbackCache.get(key)
      if (hit) return hit
      const cloud = buildFallbackCloud(p, a, g, size)
      fallbackCache.set(key, cloud)
      if (fallbackCache.size > 4) {
        // Map 迭代按插入序，队头即最旧
        const oldest = fallbackCache.keys().next().value
        if (oldest !== undefined) fallbackCache.delete(oldest)
      }
      return cloud
    }
    stageRef.current = {
      reload(newCover, newPrimary, newAccent, newGrid) {
        // 注意走 coverUrl()：桌面端会转成 guaq-media://proxy（带 ACAO:*），
        // 只有这样才能 getImageData；直接用 CDN 直链会被跨域污染，只能退到渐变兜底。
        const src = coverUrl(newCover)
        // 首次进入（挂载）没有旧点云，先同步铺一层渐变兜底，避免封面加载期间黑屏；
        // 之后切歌保留旧点云当占位 —— 不闪渐变，也省一次 2.13MB 的同步构建。
        if (!hasInitialCloud) {
          hasInitialCloud = true
          renderer.setCloud(
            getFallback(newPrimary, newAccent, newGrid, paramsRef.current.coverSize),
          )
        }
        const load = async () => {
          const my = ++token
          const size = newGrid * newGrid * CLOUD_FLOATS
          if (!scratch || scratch.length !== size) scratch = new Float32Array(size)
          const cloud = src
            ? await buildCoverCloud(src, newGrid, paramsRef.current.coverSize, scratch)
            : null
          // 卸载了、或已经有更新的请求 —— 直接丢弃，不要上传
          if (cancelled || my !== token) return
          renderer.setCloud(
            cloud ?? getFallback(newPrimary, newAccent, newGrid, paramsRef.current.coverSize),
          )
          // 切歌转场：新封面从侧倾姿态入场，弹簧自然拉回目标角（左右交替）
          kickPose(pose, ++coverSeq)
          // 若之前停在 free（拖过），kick 会把角度卡在侧倾位、惯性又不会把它拉回；
          // 交回 idle 让弹簧弹回（正在拖拽时不打断）。
          if (!drag.active) mode = 'idle'
          // 缩帧态：点云换了必须重画一帧，否则看到的是上一首的点阵
          schedule()
        }
        void load()
      },
    }

    const loop = (now: number) => {
      // dt 夹到 [0, 0.1]：时间基准回退（休眠唤醒）时负 dt 会让画面倒退一帧
      const dt = Math.min(0.1, Math.max(0, (now - last) / 1000))
      last = now
      visTime += dt

      // 音频：有真实特征就用，没有（暂停/未接入）就按时间常数 ~0.3s 衰减到 0。
      // 这样暂停后 2 秒内一定回落到静止，不会「卡在最后一帧的鼓点」。
      const frame = readAudioFrame(now)
      if (frame) {
        audio.low = frame.low
        audio.mid = frame.mid
        audio.high = frame.high
        audio.rms = frame.rms
        audio.onset = frame.onset
      } else {
        const k = Math.min(1, dt * 3.2)
        audio.low += (0 - audio.low) * k
        audio.mid += (0 - audio.mid) * k
        audio.high += (0 - audio.high) * k
        audio.rms += (0 - audio.rms) * k
        audio.onset += (0 - audio.onset) * k
      }

      // 缩放阻尼：指数逼近目标，避免滚一格跳一下
      if (Math.abs(zoom.target - zoom.cur) > 0.0005) {
        zoom.cur += (zoom.target - zoom.cur) * (1 - Math.exp(-dt * 12))
      }

      // 姿态分两种情况，互斥（拖拽中则完全不跑，角度由 pointermove 直接设定）：
      //  · free —— 拖拽松手后的惯性滑行，纯速度积分，停在被甩到的地方
      //  · idle —— 弹簧归位（默认 / 双击回正后；切歌 kick 也在这里弹回）
      //
      // ⚠️ 两条必须互斥：stepPose 每帧会给 pose 一个速度，若同时跑 applyInertia，
      // 下一帧会把这点速度当成「还在甩」并覆盖 ty/tp —— 弹簧刚启动就被自己刹车。
      if (!drag.active) {
        if (mode === 'free') {
          applyInertia(pose, dt, paramsRef.current.yawMax, paramsRef.current.pitchMax)
        } else {
          stepPose(pose, dt)
        }
      }

      // 参数同步：引用变了（设置面板）或缩放变了才重建对象，避免每帧 new
      if (
        renderer &&
        (paramsRef.current !== lastParams || Math.abs(zoom.cur - lastZoom) > 0.0005)
      ) {
        // 缩放是改相机距离，不是改 fov —— 改 fov 会让 --ps-persp 失效，
        // 歌词和点云的透视就对不上了（persp 只跟视口高与 fov 有关）
        renderer.setParams({ ...paramsRef.current, cameraZ: paramsRef.current.cameraZ / zoom.cur })
        lastParams = paramsRef.current
        lastZoom = zoom.cur
      }

      // 同一帧、同一个数，写给歌词容器（与下面的 uModel 矩阵零相位差）
      const lyricEl = lyricRef?.current
      if (lyricEl) {
        const yd = pose.yaw / DEG
        const pd = pose.pitch / DEG
        if (Math.abs(yd - lastCssYaw) > 0.01) {
          lyricEl.style.setProperty('--ps-yaw', yd.toFixed(3) + 'deg')
          lastCssYaw = yd
        }
        if (Math.abs(pd - lastCssPitch) > 0.01) {
          lyricEl.style.setProperty('--ps-pitch', pd.toFixed(3) + 'deg')
          lastCssPitch = pd
        }
      }

      renderer.render(visTime, audio, pose.yaw, pose.pitch)
      // 缩帧态：渲染完这一帧不再续帧，等下一次交互再来画（见 schedule）
      raf = reduced ? 0 : requestAnimationFrame(loop)
    }
    schedule()

    // 用户在系统设置里随时可改「减少动态效果」：开启时让当前帧收尾后自然停下
    // （loop 末尾据 reduced 决定是否续帧），关闭时重新计时并立刻恢复动画，
    // 避免把「暂停了很久」的 dt 一次性灌进弹簧（会被夹到 0.1s，但仍应先重置基准）。
    const offReduced = onReducedMotionChange((v) => {
      reduced = v
      if (v) return
      last = performance.now()
      schedule()
    })

    return () => {
      cancelled = true
      // 先摘 reload 句柄再 dispose：卸载/重建期间小 effect 不会摸到旧 renderer
      stageRef.current = null
      cancelAnimationFrame(raf)
      offReduced()
      ro.disconnect()
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', onPointerUp)
      window.removeEventListener('pointercancel', onPointerUp)
      canvas.removeEventListener('pointerdown', onPointerDown)
      canvas.removeEventListener('wheel', onWheel)
      canvas.removeEventListener('dblclick', onDblClick)
      renderer.dispose()
    }
    // lyricRef 是父组件的 useRef，身份稳定 —— 把它列进来只是满足 hooks 规则，
    // 实际不会触发重建。cover/primary/accent/grid 走下面的 reload effect。
  }, [lyricRef])

  // 点云重建入口：cover/primary/accent/grid 任何一项变化都只走 reload 轻量路径
  // （重建点云 → setCloud 重传），绝不重启上面的 GL effect。挂载时本 effect 在
  // 主 effect 之后执行，stageRef 已就绪；StrictMode 双执行由 token + 卸载守卫兜住。
  useEffect(() => {
    stageRef.current?.reload(cover, primary, accent, grid)
  }, [cover, primary, accent, grid])

  return (
    <canvas
      ref={canvasRef}
      className={className}
      // 尺寸交给布局，像素尺寸由 renderer 按 DPR 设；这里只保证它是块级且撑满容器
      style={{ display: 'block', width: '100%', height: '100%' }}
    />
  )
}
