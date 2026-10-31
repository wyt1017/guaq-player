/**
 * 封面 → 点云。
 *
 * 一个 220×220 的网格从封面里采样出 48,400 个点，每个点带上
 * 位置 / 线性颜色 / 尺寸抖动 / 随机相位 / 梯度 / sRGB 亮度 / 主体权重。
 *
 * 两个关键设计：
 *  1. **亮度单独存一列（aLum，sRGB 语义）**。颜色已经 pow(2.2) 线性化，用它反算亮度
 *     会让中调整体偏低，浮雕阈值（按 sRGB 定）失效 —— 详见 docs/粒子空间方案.md §6.2。
 *  2. **按亮度预排序（远→近）**。渲染时关掉深度测试，遮挡关系完全由绘制顺序决定；
 *     暗部（后凹）先画、亮部（前凸）后画，点云才有「浮起来」的立体感。
 *     不排序的话远处的点会随机盖住近处的点，整块看起来是平的。
 */
import { CLOUD_FLOATS, type CoverCloud } from './types'

/** 图片加载超时（毫秒）。与 colorEngine 取色用的值一致，避免两处行为不一致 */
const IMAGE_TIMEOUT_MS = 4000

/** 确定性 hash：同一个下标每次重建都得到相同的相位/抖动，避免切画质时点阵闪烁 */
function hash1(n: number): number {
  const x = Math.sin(n * 12.9898) * 43758.5453
  return x - Math.floor(x)
}

/**
 * sRGB → 线性查找表（0..255）。
 *
 * 48,400 个点 × 3 通道 = 145,200 次 pow()，实测占构建耗时的一半以上。
 * 输入本来就只有 256 种可能（8-bit 通道），预先算成表直接查，省掉全部 pow。
 */
const SRGB_TO_LINEAR = (() => {
  const t = new Float32Array(256)
  for (let i = 0; i < 256; i++) t[i] = Math.pow(i / 255, 2.2)
  return t
})()

/** 排序分桶数：亮度量化到 128 档，误差 1/128 ≈ 0.008，对应 z 差远小于点间距，肉眼无感 */
const SORT_BUCKETS = 128

/**
 * 把一张已经缩到 grid×grid 的 RGBA 像素打成点云。
 *
 * 独立导出（而不是塞在 buildCoverCloud 里）有两个理由：
 *  · 它是纯计算，不依赖 DOM，可以直接在 Node 里跑探针验证数学；
 *  · 兜底点云（渐变）也走这条路径，保证两条来源的顶点布局永远一致。
 *
 * `out`：调用方可传入复用的顶点缓冲（48,400 × 11 ≈ 2.13MB，切歌频繁时省掉反复大分配）。
 *  只适用于「上传 GPU 后即弃」的场景——要把云缓存起来就必须各自分配，
 *  否则下一次构建会把缓存条目的数据原地写花。不传则行为与纯分配版完全一致。
 */
export function packCloud(
  pixels: Uint8ClampedArray,
  grid: number,
  coverSize: number,
  out?: Float32Array,
): CoverCloud {
  if (grid < 2) throw new Error(`[粒子] 网格边长至少为 2，收到 ${grid}`)
  const n = grid * grid
  if (pixels.length < n * 4) {
    throw new Error(`[粒子] 像素数据不足：期望 ${n * 4}，收到 ${pixels.length}`)
  }

  // ── 1. 亮度平面（sRGB，保留原值） ──
  const lum = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    const o = i * 4
    lum[i] = (0.2126 * pixels[o] + 0.7152 * pixels[o + 1] + 0.0722 * pixels[o + 2]) / 255
  }

  // ── 2. 按亮度升序排好绘制顺序（暗→亮，等价于远→近） ──
  //
  // 用计数排序而不是 Array.prototype.sort：48,400 个元素的比较排序实测要 30ms+，
  // 而亮度只有 8-bit 精度，分 128 桶的计数排序是 O(n)、零比较函数调用。
  // 同桶内的点保持原扫描顺序（行优先），视觉上无差别。
  const bucketStart = new Int32Array(SORT_BUCKETS + 1)
  for (let i = 0; i < n; i++) {
    bucketStart[Math.min(SORT_BUCKETS - 1, (lum[i] * SORT_BUCKETS) | 0)]++
  }
  let acc = 0
  for (let b = 0; b < SORT_BUCKETS; b++) {
    const c = bucketStart[b]
    bucketStart[b] = acc
    acc += c
  }
  const order = new Uint32Array(n)
  for (let i = 0; i < n; i++) {
    const b = Math.min(SORT_BUCKETS - 1, (lum[i] * SORT_BUCKETS) | 0)
    order[bucketStart[b]++] = i
  }

  // ── 3. 按排好的顺序写顶点缓冲 ──
  const data = out && out.length === n * CLOUD_FLOATS ? out : new Float32Array(n * CLOUD_FLOATS)
  const step = coverSize / (grid - 1)
  const half = coverSize / 2
  let w = 0

  for (let k = 0; k < n; k++) {
    const i = order[k]
    const col = i % grid
    const row = (i - col) / grid
    const o = i * 4

    // Sobel（边界夹取）：给点云边缘一点「锐利度」信息，着色器用它提亮轮廓
    const xm = col > 0 ? col - 1 : 0
    const xp = col < grid - 1 ? col + 1 : grid - 1
    const ym = row > 0 ? row - 1 : 0
    const yp = row < grid - 1 ? row + 1 : grid - 1
    const tl = lum[ym * grid + xm]
    const tc = lum[ym * grid + col]
    const tr = lum[ym * grid + xp]
    const ml = lum[row * grid + xm]
    const mr = lum[row * grid + xp]
    const bl = lum[yp * grid + xm]
    const bc = lum[yp * grid + col]
    const br = lum[yp * grid + xp]
    const gx = -tl - 2 * ml - bl + tr + 2 * mr + br
    const gy = -tl - 2 * tc - tr + bl + 2 * bc + br
    const grad = Math.min(1, Math.sqrt(gx * gx + gy * gy) * 2.2)

    data[w++] = (col / (grid - 1) - 0.5) * coverSize
    // 图像第 0 行在最上方，世界坐标 y 向上为正，所以这里取反
    data[w++] = (0.5 - row / (grid - 1)) * coverSize
    data[w++] = 0
    data[w++] = SRGB_TO_LINEAR[pixels[o]]
    data[w++] = SRGB_TO_LINEAR[pixels[o + 1]]
    data[w++] = SRGB_TO_LINEAR[pixels[o + 2]]
    data[w++] = 0.9 + hash1(i + 7) * 0.2
    data[w++] = hash1(i)
    data[w++] = grad
    data[w++] = lum[i]
    data[w++] = 0 // subject：v1 不做主体抬升
  }

  return { data, count: n, grid, half, step }
}

/** 复用同一个离屏 canvas，避免每次换封面都新建（48k 次 drawImage 很贵） */
let sampler: HTMLCanvasElement | null = null
let samplerCtx: CanvasRenderingContext2D | null = null

function getSampler(grid: number): CanvasRenderingContext2D | null {
  if (typeof document === 'undefined') return null
  if (!sampler) {
    sampler = document.createElement('canvas')
    samplerCtx = sampler.getContext('2d', { willReadFrequently: true })
  }
  if (!samplerCtx) return null
  if (sampler.width !== grid || sampler.height !== grid) {
    sampler.width = grid
    sampler.height = grid
  }
  return samplerCtx
}

/** 加载图片；跨域时部分 CDN 不返回 CORS 头，onerror 会触发，超时兜底避免永久挂起 */
function loadImage(url: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image()
    img.crossOrigin = 'anonymous'
    const timer = setTimeout(() => {
      // 光 resolve 不够：慢图会在后台继续下载/解码，白占带宽与内存。
      // 先摘掉 handler 再置空 src（置空本身会触发一次 error，摘掉就不会误 resolve）
      img.onload = null
      img.onerror = null
      img.src = ''
      resolve(null)
    }, IMAGE_TIMEOUT_MS)
    img.onload = () => {
      clearTimeout(timer)
      resolve(img)
    }
    img.onerror = () => {
      clearTimeout(timer)
      resolve(null)
    }
    img.src = url
  })
}

/**
 * 从封面地址构建点云。失败（加载不到 / canvas 被跨域污染）时返回 null，
 * 由调用方退到 buildFallbackCloud —— 粒子空间不能因为一张封面挂掉就白屏。
 *
 * `out`：透传给 packCloud 的复用缓冲，语义约束见 packCloud 注释。
 */
export async function buildCoverCloud(
  url: string,
  grid: number,
  coverSize: number,
  out?: Float32Array,
): Promise<CoverCloud | null> {
  if (!url) return null
  const img = await loadImage(url)
  if (!img) return null

  const ctx = getSampler(grid)
  if (!ctx) return null

  // 居中裁成正方形：封面统一方裁，点云才是正方形，不会被拉伸
  const side = Math.min(img.naturalWidth || img.width, img.naturalHeight || img.height)
  if (side <= 0) return null
  ctx.clearRect(0, 0, grid, grid)
  ctx.drawImage(
    img,
    ((img.naturalWidth || img.width) - side) / 2,
    ((img.naturalHeight || img.height) - side) / 2,
    side,
    side,
    0,
    0,
    grid,
    grid,
  )

  let pixels: Uint8ClampedArray
  try {
    pixels = ctx.getImageData(0, 0, grid, grid).data
  } catch (err) {
    // 画布被跨域污染时 getImageData 抛 SecurityError。
    // 桌面端封面走 guaq-media:// 代理（带 ACAO:*），正常不会走到这里。
    console.warn('[dbg] 粒子点云取色失败（画布被污染），改用渐变兜底:', err)
    return null
  }
  return packCloud(pixels, grid, coverSize, out)
}

/**
 * 兜底点云：用主色 → 强调色的径向渐变当封面。
 * 视觉上不空，而且颜色仍然跟着当前歌曲走，不会突然变成一个「灰色方块」。
 */
export function buildFallbackCloud(
  primary: string,
  accent: string,
  grid: number,
  coverSize: number,
): CoverCloud {
  const ctx = getSampler(grid)
  if (!ctx) {
    // 没有 DOM（Node 探针 / 极端环境）：给一片中性深色的点云，保证函数总能返回
    const n = grid * grid
    const data = new Float32Array(n * CLOUD_FLOATS)
    const step = coverSize / (grid - 1)
    for (let i = 0; i < n; i++) {
      const col = i % grid
      const row = (i - col) / grid
      const o = i * CLOUD_FLOATS
      data[o] = (col / (grid - 1) - 0.5) * coverSize
      data[o + 1] = (0.5 - row / (grid - 1)) * coverSize
      data[o + 6] = 1
      data[o + 7] = hash1(i)
    }
    return { data, count: n, grid, half: coverSize / 2, step }
  }

  const r = grid / 2
  const g = ctx.createRadialGradient(r, r, 2, r, r, r * 1.15)
  g.addColorStop(0, primary)
  g.addColorStop(1, accent)
  ctx.fillStyle = g
  ctx.fillRect(0, 0, grid, grid)
  // canvas 的 fillStyle 直接接受 CSS 颜色字符串（hex / rgb / color-mix 计算后的值），
  // 不需要自己写颜色解析器
  const pixels = ctx.getImageData(0, 0, grid, grid).data
  return packCloud(pixels, grid, coverSize)
}
