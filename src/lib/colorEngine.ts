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
  return hslToHex(h, Math.max(0, Math.min(100, s * 100 + ds)), Math.max(0, Math.min(100, l * 100 + dl)))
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

/** 全局缓存：同一封面重复取色（如封面同时出现在播放页与队列）只解析一次。 */
const cache = new Map<string, Palette>()

const FALLBACK: Palette = {
  primary: '#7c7dff',
  secondary: '#ff5f8f',
  accent: '#9be7ff',
  base: '#07070c',
}

/**
 * 从封面图 URL 提取调色板。失败或图片未加载时返回中性偏冷的默认调色板，
 * 保证界面永远有可用的光影，不会因为取色失败而白屏或无色。
 */
export async function extractPalette(url: string | undefined): Promise<Palette> {
  if (!url) return FALLBACK
  const hit = cache.get(url)
  if (hit) return hit

  const c = getCtx()
  if (!c) return FALLBACK

  const img = await new Promise<HTMLImageElement | null>((resolve) => {
    const im = new Image()
    im.crossOrigin = 'anonymous'
    // 封面跨域时部分 CDN 不返回 CORS 头，onerror 会触发；超时兜底避免永久挂起。
    // 这里不用同源 /media 代理：走代理需要额外的服务端改动，而取色失败时
    // FALLBACK 已经能保证界面可用，代理的收益不足以抵消复杂度。
    const timer = setTimeout(() => resolve(null), 4000)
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
  if (!img) return FALLBACK

  try {
    c.drawImage(img, 0, 0, 24, 24)
  } catch {
    return FALLBACK
  }

  let data: Uint8ClampedArray
  try {
    data = c.getImageData(0, 0, 24, 24).data
  } catch {
    // 画布被跨域污染时 getImageData 会抛 SecurityError
    return FALLBACK
  }

  // 按亮度分 6 桶，每桶累计 HSL 分量，最后取样本数最多的桶
  const BUCKETS = 6
  const buckets = Array.from({ length: BUCKETS }, () => ({ n: 0, h: 0, s: 0, l: 0 }))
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
    bk.h += h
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
  if (best.n === 0) return FALLBACK

  const h = best.h / best.n
  const s = Math.max(18, Math.min(92, (best.s / best.n) * 100))
  const l = best.l / best.n
  // 主色提到偏亮区间，保证玻璃层上的文字有足够对比度
  const primary = hslToHex(h, s, Math.max(46, Math.min(72, l * 100 + 12)))
  const palette: Palette = {
    primary,
    secondary: shift(primary, 14, -12),
    accent: shift(primary, 26, 14),
    base: hslToHex(h, Math.min(60, s * 0.5), 6),
  }
  cache.set(url, palette)
  return palette
}

/** 无封面时的呼吸色板（青→紫），用于空状态与加载中 */
export const IDLE_PALETTE = FALLBACK