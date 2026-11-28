/**
 * 自定义背景的亮度采样：决定「压暗遮罩该多重」。
 *
 * 为什么需要：整套视觉是「深色底 + 浅字」，文字弱化档（--text-low/dim）
 * 在亮底上会直接消失。此前的做法是给遮罩一个固定的高下限，结果是
 * **暗素材也被一起压暗** —— 用户反馈「看不出背景素材」。
 * 正确做法是让遮罩跟着素材亮度走：暗素材几乎不压（原样可见），
 * 亮素材才逐级加强，压到文字还能读为止。
 *
 * 采样全部在渲染层完成（不占用主进程）：
 *   · 图片 —— 隐藏的 <img>（crossOrigin）画进 32×32 canvas 取平均亮度；
 *   · 视频 —— 隐藏的 <video> 取第一帧（seek 到 10% 位置，避开黑场片头）；
 *   · 跨源读像素需要 guaq-media 协议带 CORS 头（见 mediaProtocol.ts），
 *     读不到时**不做任何可视化假设**，直接回退保守值（DEFAULT_SCRIM），
 *     显示层完全不受影响 —— 采样失败最多是压得保守一点，不会白屏。
 */

/** 采样失败时使用的保守压暗下限（与修复前行为一致，保证可读） */
export const DEFAULT_SCRIM = 0.9

/** 遮罩平均合成效率：两层渐变（径向暗角 + 线性压暗）叠加后的实测等效值。
    数值偏保守（估高会让遮罩欠压），改遮罩层结构时需要同步复核。 */
const SCRIM_EFFICIENCY = 0.77
/** 素材层（.bg-custom）在默认档的不透明度近似值，参与亮度合成估算 */
const CUSTOM_OPACITY = 0.9
/** 压暗后希望把背景压到的线性亮度上限。
    取 0.12 而不是更低的 0.06：白字在 0.12 的底上仍有 ≈6:1，已经超过
    WCAG AA 的 4.5:1；再往下压只是无谓地牺牲素材可见度（用户的核心诉求）。
    局部高光造成的可读性问题由「文字区柔性承托」兜底，不靠整页压死。 */
const TARGET_LUMA = 0.12
/** 遮罩下限：低于此值遮罩几乎看不出来，暗素材保持原样 */
const MIN_SCRIM = 0.55
/** 遮罩上限：再高压暗收益递减，还会把素材压成一块平色、自定义背景等于失效 */
const MAX_SCRIM = 0.88

/** 采样结果缓存：同一个素材反复切模式/切歌不必重复解码 */
const cache = new Map<string, number>()

/**
 * 把素材平均亮度（线性 0~1）映射成压暗遮罩的不透明度下限。
 *
 * 推导：合成后亮度 = CUSTOM_OPACITY × L × (1 − SCRIM_EFFICIENCY × O)，
 * 令其等于 TARGET_LUMA 解出 O，再夹在 [MIN, MAX] 之间。
 * 实测：纯白 → 0.88（上限）；中灰 #808080 → ≈0.62；暗色视频（线性 0.15）→ 0.55（下限）。
 *
 * 2026-11-15 下限从 0.35 提到 0.55：0.35 时「亮而不白」的素材（金黄/夕阳/雪景类）
 * 只有极薄的压暗，搜索列表的歌手名、筛选计数、空态按钮直接糊进画面（实测截图见
 * docs/ux-audit-20261115/）。上限同时从 0.95 降到 0.88：0.95 会把纯白素材压成
 * 近黑色，用户选的白图等于没生效。真要不糊，页面级还有一层兜底（components.css
 * 的 `.app-main::before`），两级叠加才够。
 */
export function scrimFromLuma(luma: number): number {
  // 采样失败（-1 / NaN）：保守值，宁可按亮素材处理也别让文字糊掉
  if (!Number.isFinite(luma) || luma <= 0) return DEFAULT_SCRIM
  const demand = 1 - TARGET_LUMA / (CUSTOM_OPACITY * luma)
  const o = demand / SCRIM_EFFICIENCY
  return Math.min(MAX_SCRIM, Math.max(MIN_SCRIM, o))
}

/** sRGB 分量 → 线性亮度（WCAG 相对亮度口径，人眼感知更接近） */
function srgbToLinear(v: number): number {
  const s = v / 255
  return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
}

/** 把画面画进小 canvas 取平均线性亮度；透明像素按 alpha 加权，避免全透明区域拉低均值 */
function measure(source: CanvasImageSource): number {
  try {
    const N = 32
    const canvas = document.createElement('canvas')
    canvas.width = N
    canvas.height = N
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) return -1
    ctx.drawImage(source, 0, 0, N, N)
    const { data } = ctx.getImageData(0, 0, N, N)
    let sum = 0
    let weight = 0
    for (let i = 0; i < data.length; i += 4) {
      const a = data[i + 3] / 255
      if (a === 0) continue
      const y =
        0.2126 * srgbToLinear(data[i]) +
        0.7152 * srgbToLinear(data[i + 1]) +
        0.0722 * srgbToLinear(data[i + 2])
      sum += y * a
      weight += a
    }
    return weight > 0 ? sum / weight : -1
  } catch {
    // canvas 被跨源图像污染（协议未带 CORS 头）时抛 SecurityError
    return -1
  }
}

function sampleImage(src: string): Promise<number> {
  return new Promise((resolve) => {
    const img = new Image()
    // 与 guaq-media 协议的 CORS 头配套；Web 端同源静态文件不受影响
    img.crossOrigin = 'anonymous'
    const timer = window.setTimeout(() => resolve(-1), 5000)
    const finish = (v: number) => {
      window.clearTimeout(timer)
      resolve(v)
    }
    img.onload = () => finish(measure(img))
    // 加载失败（文件被删）或 CORS 不成立都走这里：交给调用方回退保守值
    img.onerror = () => finish(-1)
    img.src = src
  })
}

function sampleVideo(src: string): Promise<number> {
  return new Promise((resolve) => {
    const video = document.createElement('video')
    video.crossOrigin = 'anonymous'
    video.muted = true
    video.playsInline = true
    video.preload = 'auto'
    // 必须挂进文档：未挂载的 <video> 在后台/无头环境里可能永远不解码
    // （Chromium 会把它当成「没有渲染需求」而推迟取帧），表现为必然超时。
    // 尺寸压到 2px + opacity 0，不给布局留痕迹。
    video.style.cssText =
      'position:fixed;left:-9999px;top:0;width:2px;height:2px;opacity:0;pointer-events:none'
    let settled = false
    const timer = window.setTimeout(() => finish(-1), 8000)
    const finish = (v: number) => {
      if (settled) return
      settled = true
      window.clearTimeout(timer)
      video.remove()
      resolve(v)
    }
    video.onerror = () => finish(-1)
    video.onloadeddata = () => {
      // 多个采样点取**最大值**：循环短片常常「开头暗、中段有高光」，只取一帧
      // 会把整段视频判成暗素材，于是最亮的那几秒遮罩最薄、文字正好糊掉
      // （实测内置 preset-genshin.mp4 就是这样被判成 0.35 的）。
      // 取 max 的代价是暗素材可能被多压一点——这比「读不出来」划算。
      const dur = video.duration || 0
      const points = dur > 1 ? [Math.min(1, dur * 0.1), Math.min(dur - 0.2, dur * 0.6)] : []
      if (points.length === 0) {
        finish(measure(video))
        return
      }
      let i = 0
      let best = -1
      const step = () => {
        if (i >= points.length) {
          finish(best >= 0 ? best : -1)
          return
        }
        const target = points[i++]
        const take = () => {
          const v = measure(video)
          if (v > best) best = v
          step()
        }
        // 目标位置与当前播放点重合时不会再触发 seeked，必须直接量
        if (Math.abs(video.currentTime - target) < 0.05) {
          take()
          return
        }
        video.onseeked = take
        try {
          video.currentTime = target
        } catch {
          take()
        }
      }
      step()
    }
    video.src = src
    document.body.appendChild(video)
    // 显式 load：只在部分浏览器上设 src 才会自动开始取数据
    video.load()
  })
}

/**
 * 采样背景素材的平均亮度（线性 0~1）；失败返回 -1。
 * 结果按 src 缓存 —— 同一素材切换背景模式、切歌都不会重复解码。
 */
export function sampleBgLuma(src: string, isVideo: boolean): Promise<number> {
  const hit = cache.get(src)
  if (hit !== undefined) return Promise.resolve(hit)
  const p = isVideo ? sampleVideo(src) : sampleImage(src)
  return p.then((v) => {
    // 只缓存成功结果：失败可能是暂时的（文件正在写、解码器未就绪）
    if (v >= 0) cache.set(src, v)
    return v
  })
}
