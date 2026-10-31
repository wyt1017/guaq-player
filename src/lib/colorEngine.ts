/**
 * 封面取色引擎：从专辑封面提取主色，驱动整页光影。
 *
 * 做法：把封面缩到极小尺寸（24×24）画进离屏 canvas，读取像素后做「按亮度分桶
 * 取众数」的聚类。相比逐像素遍历，这种做法既快又能天然忽略封面上的零星亮色
 * （如文字、白边），取到的是真正的视觉主色而非噪点。
 *
 * 输出为 OKLCH 近似值，理由：光影层需要的是「看起来对」的感知一致的颜色，
 * 而封面主色往往饱和度很高，直接用 HSL 混光影容易出现脏灰色。
 */

export interface Palette {
  /** 主色（主导色，饱和度最高的那一桶） */
  primary: string
  /** 次色（明度差异最大的另一桶，用于光影层次） */
  secondary: string
  /** 强调色（主色的高亮偏移，用作高光/描边） */
  accent: string
  /** 背景基色（极暗版本主色，用于页面底色） */
  base: string
  /** 主色之上的推荐前景色（黑或白），保证 ≥4.5:1 —— 见 pickOnColor */
  onPrimary: string
  /**
   * 按钮渐变专用端点：与 primary/accent 同色相，但被调成**等亮度**，
   * 使单一前景色对渐变两端都达标（onAccent）。
   */
  gradFrom: string
  gradTo: string
  /** gradFrom→gradTo 渐变之上的推荐前景色，保证两端都达标 */
  onAccent: string
}

/** HSL → hex */
function hslToHex(h: number, s: number, l: number): string {
  const S = s / 100
  const L = l / 100
  const k = (n: number) => (n + h / 30) % 12
  const a = S * Math.min(L, 1 - L)
  const f = (n: number) => L - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)))
  const to = (v: number) =>
    Math.round(255 * v)
      .toString(16)
      .padStart(2, '0')
  return `#${to(f(0))}${to(f(8))}${to(f(4))}`
}

function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace('#', '')
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)]
}

/**
 * WCAG 相对亮度（0~1）。
 *
 * 为什么需要它而不能只看 HSL 的 L：HSL 亮度是「最亮通道与最暗通道的均值」，
 * 与人眼感知无关。亮黄 #ffe600 的 HSL L≈50% 与中蓝的 L≈50% 相同，但前者
 * 相对亮度约 0.79、后者约 0.07 —— 相差 11 倍。实测按 HSL 亮度封顶（L≤58）
 * 对亮黄仍只有 1.32:1 对比度，必须用真实亮度判定。
 */
export function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((v) => {
    const c = v / 255
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

/** WCAG 对比度（1~21） */
export function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [relativeLuminance(a), relativeLuminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

const WHITE = '#ffffff'
/** 前景深色用**纯黑**而非近黑 #0a0a12：纯黑把「黑白对比度曲线交点」抬到
 *  L≈0.1791、交点处对比度 4.582，从而保证任意背景色都有 ≥4.58:1；
 *  换成 #0a0a12 交点降到 4.436，会略低于 AA 正文 4.5 门槛（实测复现）。 */
const BLACK = '#000000'

/**
 * 为给定背景色挑选对比度更高的前景色（黑或白）。
 *
 * 数学性质：白与黑对该背景的对比度曲线在 L≈0.1791 处相交，此时两者均约
 * 4.582:1。因此「取对比度更大的一方」对**任意**背景色都保证 ≥4.58:1，
 * 恒满足 WCAG AA 正文要求（4.5:1），无需迭代调整背景色。
 */
export function pickOnColor(bg: string): string {
  return contrastRatio(WHITE, bg) >= contrastRatio(BLACK, bg) ? WHITE : BLACK
}

/**
 * 在**指定色相/饱和度**下，二分搜索 HSL 明度，使结果的相对亮度逼近目标。
 *
 * 用途：渐变上的文字需要单一前景色同时满足两端，而深→浅渐变做不到
 * （实测 primary/accent 跨度过大时最好也只有 3.68:1）。把渐变两端调成
 * **等亮度**（只差色相）后，同一前景色对两端都成立。
 *
 * 为什么必须显式传 h/s 而不能从 hex 反解：目标色常接近白色（accent 经
 * shift(+26,+14) 后常在 L≈95%），此区间 HSL 反解数值极不稳定——实测把
 * 亮黄封面(#f7e645, h=54)的 accent 反解成了 h=304（洋红），渐变完全跑偏。
 */
export function matchLuminanceAtHue(h: number, s: number, targetHex: string): string {
  const target = relativeLuminance(targetHex)
  let lo = 0
  let hi = 100
  let best = hslToHex(h, s, 50)
  let bestErr = Number.POSITIVE_INFINITY
  for (let i = 0; i < 26; i++) {
    const mid = (lo + hi) / 2
    const cand = hslToHex(h, s, mid)
    const err = Math.abs(relativeLuminance(cand) - target)
    if (err < bestErr) {
      bestErr = err
      best = cand
    }
    if (relativeLuminance(cand) < target) lo = mid
    else hi = mid
  }
  return best
}

/**
 * 为「两端点渐变」挑前景色：必须同时满足两端。
 * 取候选色在两端中较差的那个对比度，选更优的候选。
 * 仅当两端亮度接近时才能达标；调用方应先做等亮度化（见 buildPalette）。
 */
export function pickOnGradient(a: string, b: string): string {
  const worst = (fg: string) => Math.min(contrastRatio(fg, a), contrastRatio(fg, b))
  return worst(WHITE) >= worst(BLACK) ? WHITE : BLACK
}

/** 在 OKLCH 近似空间里调整明度/饱和度，输出 hex。用于从主色派生同色系的层次色。 */
function shift(hex: string, dl: number, ds: number): string {
  const [r, g, b] = hexToRgb(hex)
  const max = Math.max(r, g, b) / 255
  const min = Math.min(r, g, b) / 255
  const l = (max + min) / 2
  let h = 0
  let s = 0
  if (max !== min) {
    const d = max - min
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
    if (max === r) h = (g - b) / d + (g < b ? 6 : 0)
    else if (max === g) h = (b - r) / d + 2
    else h = (r - g) / d + 4
    h *= 60
  }
  return hslToHex(
    h,
    Math.max(0, Math.min(100, s * 100 + ds)),
    Math.max(0, Math.min(100, l * 100 + dl)),
  )
}

let canvas: HTMLCanvasElement | null = null
let ctx: CanvasRenderingContext2D | null = null

function getCtx(): CanvasRenderingContext2D | null {
  if (typeof document === 'undefined') return null
  if (!ctx) {
    canvas = document.createElement('canvas')
    canvas.width = 24
    canvas.height = 24
    ctx = canvas.getContext('2d', { willReadFrequently: true })
  }
  return ctx
}

/**
 * 全局缓存：同一封面重复取色（如封面同时出现在播放页与队列）只解析一次。
 *
 * FIFO 上限 32 条：调色板对象本身很小，但键是封面 URL——每首歌一个新键，
 * 长会话（连续听几百首）不设上限会无限涨。32 张封面足够覆盖同时可见的
 * 消费面（播放页 / 队列 / 每日推荐）；被淘汰的键下次遇到只是重新取色一次，
 * 无正确性代价。与 ParticleStage 的兜底云缓存同一套 FIFO 模式。
 */
const CACHE_CAP = 32
const cache = new Map<string, Palette>()

const FALLBACK: Palette = {
  primary: '#7c7dff',
  secondary: '#ff5f8f',
  accent: '#9be7ff',
  base: '#07070c',
  // 以下字段由 buildPalette 统一补全，此处占位以保持类型完整
  onPrimary: '#ffffff',
  gradFrom: '#7c7dff',
  gradTo: '#9be7ff',
  onAccent: '#ffffff',
}

/**
 * 组装调色板，并补齐对比度安全的前景色令牌。
 *
 * 渐变端点做等亮度化：gradTo 取 primary 的色相偏移 +35°、**同一相对亮度**，
 * 于是渐变只差色相、亮度恒定，单一前景色对两端同时成立。
 * 若不做等亮度化，深色封面（primary 暗、accent 亮）会出现「黑字白字都不
 * 达标」，实测最差仅 3.68:1。
 *
 * @param hue primary 的色相（度）。显式传入而非从 hex 反解——见 matchLuminanceAtHue。
 * @param sat primary 的饱和度（0~100）
 */
function buildPalette(
  primary: string,
  secondary: string,
  accent: string,
  base: string,
  hue: number,
  sat: number,
): Palette {
  const gradFrom = primary
  const gradTo = matchLuminanceAtHue((hue + 35) % 360, sat, primary)
  return {
    primary,
    secondary,
    accent,
    base,
    onPrimary: pickOnColor(primary),
    gradFrom,
    gradTo,
    onAccent: pickOnGradient(gradFrom, gradTo),
  }
}

/** 取色失败/透明封面时的中性调色板（同样补全前景令牌）。
 *  兜底色 #7c7dff 的 hsl 为 (240, 100%, 74%)，故此处按该 h/s 生成渐变端点。 */
const FALLBACK_READY: Palette = buildPalette(
  FALLBACK.primary,
  FALLBACK.secondary,
  FALLBACK.accent,
  FALLBACK.base,
  240,
  100,
)

/**
 * 从封面图 URL 提取调色板。失败或图片未加载时返回中性偏冷的默认调色板，
 * 保证界面永远有可用的光影，不会因为取色失败而白屏或无色。
 */
export async function extractPalette(url: string | undefined): Promise<Palette> {
  if (!url) return FALLBACK_READY
  const hit = cache.get(url)
  if (hit) return hit

  const c = getCtx()
  if (!c) return FALLBACK_READY

  const img = await new Promise<HTMLImageElement | null>((resolve) => {
    const im = new Image()
    im.crossOrigin = 'anonymous'
    // 封面跨域时部分 CDN 不返回 CORS 头，onerror 会触发；超时兜底避免永久挂起。
    // 这里不用同源 /media 代理：走代理需要额外的服务端改动，而取色失败时
    // FALLBACK 已经能保证界面可用，代理的收益不足以抵消复杂度。
    const timer = setTimeout(() => {
      // 光 resolve 不够：慢图会在后台继续下载/解码。先摘 handler 再置空 src
      // （置空本身会触发一次 error，摘掉就不会误走 resolve(im) 分支）
      im.onload = null
      im.onerror = null
      im.src = ''
      resolve(null)
    }, 4000)
    im.onload = () => {
      clearTimeout(timer)
      resolve(im)
    }
    im.onerror = () => {
      clearTimeout(timer)
      resolve(null)
    }
    im.src = url
  })
  if (!img) return FALLBACK_READY

  try {
    c.drawImage(img, 0, 0, 24, 24)
  } catch {
    return FALLBACK_READY
  }

  let data: Uint8ClampedArray
  try {
    data = c.getImageData(0, 0, 24, 24).data
  } catch {
    // 画布被跨域污染时 getImageData 会抛 SecurityError
    return FALLBACK_READY
  }

  // 按亮度分 6 桶，每桶累计 HSL 分量，最后取样本数最多的桶。
  // 色相按单位向量累加（sin/cos）而非直接累加角度：色相是环形量，
  // 直接算术平均在 0°/360° 交界处会出错——一半 350°、一半 10° 的封面
  // 会被平均成 180°（青），而正确答案是 0°（红）。
  const BUCKETS = 6
  const buckets = Array.from({ length: BUCKETS }, () => ({
    n: 0,
    sin: 0,
    cos: 0,
    s: 0,
    l: 0,
  }))
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] < 128) continue
    const r = data[i] / 255
    const g = data[i + 1] / 255
    const b = data[i + 2] / 255
    const max = Math.max(r, g, b)
    const min = Math.min(r, g, b)
    const l = (max + min) / 2
    const d = max - min
    let h = 0
    let s = 0
    if (d !== 0) {
      s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
      if (max === r) h = (g - b) / d + (g < b ? 6 : 0)
      else if (max === g) h = (b - r) / d + 2
      else h = (r - g) / d + 4
      h *= 60
    }
    const bi = Math.min(BUCKETS - 1, Math.floor(l * BUCKETS))
    const bk = buckets[bi]
    bk.n++
    const rad = (h * Math.PI) / 180
    bk.sin += Math.sin(rad)
    bk.cos += Math.cos(rad)
    bk.s += s
    bk.l += l
  }

  let best = buckets[0]
  let bestScore = -1
  for (const bk of buckets) {
    if (bk.n === 0) continue
    // 样本数为主、饱和度为辅：既能抓住大面积主色，又不会选到灰调底色
    const score = bk.n * (1 + bk.s / bk.n)
    if (score > bestScore) {
      bestScore = score
      best = bk
    }
  }
  if (best.n === 0) return FALLBACK_READY

  // 环形均值：atan2 还原色相；灰调（sin/cos 近似抵消）时退回 0 而非 NaN
  const hue = (Math.atan2(best.sin / best.n, best.cos / best.n) * 180) / Math.PI
  const h = Number.isFinite(hue) ? (hue + 360) % 360 : 0
  const s = Math.max(18, Math.min(92, (best.s / best.n) * 100))
  const l = best.l / best.n
  // 主色抬到偏亮区间：暗封面下光影才有存在感。
  // 上限 72 是观感取舍（光影需要明亮），文字对比度由 onPrimary 令牌保证，
  // 不靠压低主色亮度来实现——实测按 HSL 亮度封顶（如 L≤58）对亮黄封面
  // 仍只有 1.32:1，因为 HSL 亮度与人眼感知无关。
  const primary = hslToHex(h, s, Math.max(46, Math.min(72, l * 100 + 12)))
  const palette = buildPalette(
    primary,
    shift(primary, 14, -12),
    shift(primary, 26, 14),
    hslToHex(h, Math.min(60, s * 0.5), 6),
    h,
    s,
  )
  cache.set(url, palette)
  if (cache.size > CACHE_CAP) {
    // Map 迭代按插入序，队头即最旧
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  return palette
}
