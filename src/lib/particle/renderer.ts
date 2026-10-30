/**
 * ParticleRenderer：粒子空间的渲染管线。
 *
 * 当前阶段（M1）的 pass 顺序：
 *   1. 场景 FBO（RGBA16F）  ← 背景 → 星空（加性）→ 封面点云（alpha）
 *   2. Bloom：亮度提取 → 5 级降采样 → 每级可分离高斯 → 逐级上采样加法叠加
 *   3. 合成到屏幕：scene + bloom × strength → ACES tone map → sRGB
 *
 * 性能约定（务必遵守，否则 48k 点会拖垮整个视图）：
 *  · rAF 内零分配：矩阵、uniform 值全部预分配复用；
 *  · 不每帧 getComputedStyle / 不每帧改 canvas.width；
 *  · 调色板只在换封面时算一次。
 */
import {
  CLOUD_ATTRS,
  CLOUD_FLOATS,
  CLOUD_STRIDE,
  DEFAULT_PARAMS,
  SILENT_AUDIO,
  type CoverCloud,
  type ParticleAudio,
  type ParticleParams,
} from './types'
import {
  GlProgram,
  bindTarget,
  createFullscreenTri,
  createRenderTarget,
  disposeRenderTarget,
  mat4Model,
  mat4Perspective,
  mat4View,
  type RenderTarget,
} from './gl'
import {
  BG_FRAG,
  BLUR_FRAG,
  BRIGHT_FRAG,
  COMPOSITE_FRAG,
  COVER_FRAG,
  COVER_VERT,
  DOWN_FRAG,
  QUAD_VERT,
  STAR_FRAG,
  STAR_VERT,
  UP_FRAG,
} from './shaders'

/** Bloom 分级数：5 级对应 1/2、1/4、1/8、1/16、1/32，覆盖到足够大的光晕半径 */
const BLOOM_LEVELS = 5

/** 星空点上限：VBO 一次分配到上限，实际画多少由 starCount 决定，改密度不用重建缓冲 */
const STAR_MAX = 3000

/** 星空每点 float 数：pos(3) + seed(2) */
const STAR_FLOATS = 5

/** 调色板（线性 RGB 0–1） */
interface Palette {
  base: [number, number, number]
  primary: [number, number, number]
  accent: [number, number, number]
}

const FALLBACK_PALETTE: Palette = {
  base: [0.02, 0.03, 0.06],
  primary: [0.1, 0.2, 0.9],
  accent: [0.5, 0.7, 1.0],
}

export class ParticleRenderer {
  private readonly gl: WebGL2RenderingContext
  private readonly canvas: HTMLCanvasElement

  private progBg: GlProgram | null = null
  private progStar: GlProgram | null = null
  private progCover: GlProgram | null = null
  private progBright: GlProgram | null = null
  private progDown: GlProgram | null = null
  private progBlur: GlProgram | null = null
  private progUp: GlProgram | null = null
  private progComposite: GlProgram | null = null

  private scene: RenderTarget | null = null
  private bloomLevels: RenderTarget[] = []
  private bloomTmps: RenderTarget[] = []
  private quadVao: WebGLVertexArrayObject | null = null

  private cloudVao: WebGLVertexArrayObject | null = null
  private cloudVbo: WebGLBuffer | null = null
  private cloudCount = 0
  private cloudStep = DEFAULT_PARAMS.coverSize / 219
  private cloudHalf = DEFAULT_PARAMS.coverSize / 2

  private starVao: WebGLVertexArrayObject | null = null
  private starVbo: WebGLBuffer | null = null

  /** 每帧复用的矩阵缓冲，避免 rAF 内 new Float32Array */
  private readonly mProj = new Float32Array(16)
  private readonly mView = new Float32Array(16)
  private readonly mModel = new Float32Array(16)

  private params: ParticleParams = { ...DEFAULT_PARAMS }
  private palette: Palette = FALLBACK_PALETTE

  /** 设备像素尺寸（= canvas.width/height） */
  private pxW = 0
  private pxH = 0

  /** 渲染目标的像素格式：RGBA16F 优先，没有 EXT_color_buffer_float 时退回 RGBA8 */
  private readonly rtInternal: number
  private readonly rtFormat: number
  private readonly rtType: number

  /** 上一帧的 draw call 数，供 HUD / 性能日志使用 */
  lastDrawCalls = 0

  private disposed = false

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas
    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false, // 点精灵自带软边，MSAA 帮不上忙还更贵
      depth: false, // 点云半透明叠加，开深度反而有 z-fighting 与排序问题
      stencil: false,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: false,
    })
    if (!gl) throw new Error('[粒子] 当前环境不支持 WebGL2')
    this.gl = gl

    // 格式探测只做一次，resize 时复用
    const canFloat = !!gl.getExtension('EXT_color_buffer_float')
    this.rtInternal = canFloat ? gl.RGBA16F : gl.RGBA8
    this.rtFormat = gl.RGBA
    this.rtType = canFloat ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE

    this.progBg = new GlProgram(gl, QUAD_VERT, BG_FRAG, 'bg')
    this.progStar = new GlProgram(gl, STAR_VERT, STAR_FRAG, 'star')
    this.progCover = new GlProgram(gl, COVER_VERT, COVER_FRAG, 'cover')
    this.progBright = new GlProgram(gl, QUAD_VERT, BRIGHT_FRAG, 'bright')
    this.progDown = new GlProgram(gl, QUAD_VERT, DOWN_FRAG, 'down')
    this.progBlur = new GlProgram(gl, QUAD_VERT, BLUR_FRAG, 'blur')
    this.progUp = new GlProgram(gl, QUAD_VERT, UP_FRAG, 'up')
    this.progComposite = new GlProgram(gl, QUAD_VERT, COMPOSITE_FRAG, 'composite')
    this.quadVao = createFullscreenTri(gl)

    // ── 封面点云 VAO ──
    this.cloudVao = gl.createVertexArray()
    this.cloudVbo = gl.createBuffer()
    if (!this.cloudVao || !this.cloudVbo) throw new Error('[粒子] 无法创建点云缓冲')
    gl.bindVertexArray(this.cloudVao)
    gl.bindBuffer(gl.ARRAY_BUFFER, this.cloudVbo)
    for (const [loc, size, offset] of CLOUD_ATTRS) {
      gl.enableVertexAttribArray(loc)
      gl.vertexAttribPointer(loc, size, gl.FLOAT, false, CLOUD_STRIDE, offset)
    }
    gl.bindVertexArray(null)

    // ── 星空 VAO ──
    this.starVao = gl.createVertexArray()
    this.starVbo = gl.createBuffer()
    if (!this.starVao || !this.starVbo) throw new Error('[粒子] 无法创建星空缓冲')
    gl.bindVertexArray(this.starVao)
    gl.bindBuffer(gl.ARRAY_BUFFER, this.starVbo)
    gl.bufferData(gl.ARRAY_BUFFER, buildStarField(), gl.STATIC_DRAW)
    const starStride = STAR_FLOATS * 4
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, starStride, 0)
    gl.enableVertexAttribArray(1)
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, starStride, 12)
    gl.bindVertexArray(null)
  }

  /** 供调试/诊断读取；外部不应长期持有 */
  get context(): WebGL2RenderingContext {
    return this.gl
  }

  get pointCount(): number {
    return this.cloudCount
  }

  setParams(p: ParticleParams): void {
    this.params = p
  }

  /** 上传点云。顶点缓冲是 STATIC_DRAW —— 只在换封面/换画质时重建 */
  setCloud(cloud: CoverCloud): void {
    const gl = this.gl
    gl.bindBuffer(gl.ARRAY_BUFFER, this.cloudVbo)
    gl.bufferData(gl.ARRAY_BUFFER, cloud.data, gl.STATIC_DRAW)
    this.cloudCount = cloud.count
    this.cloudHalf = cloud.half
    this.cloudStep = cloud.step
    this.palette = computePalette(cloud)
  }

  /**
   * 调整画布尺寸。`cssW/cssH` 是布局尺寸，`dpr` 已被调用方夹到上限。
   * 尺寸没变时直接返回 —— 否则每帧重建 FBO 会把 GPU 拖死。
   */
  resize(cssW: number, cssH: number, dpr: number): void {
    const w = Math.max(1, Math.round(cssW * dpr))
    const h = Math.max(1, Math.round(cssH * dpr))
    if (w === this.pxW && h === this.pxH && this.scene) return

    const gl = this.gl
    this.pxW = w
    this.pxH = h
    this.canvas.width = w
    this.canvas.height = h

    disposeRenderTarget(gl, this.scene)
    this.scene = createRenderTarget(gl, w, h, this.rtInternal, this.rtFormat, this.rtType)

    // Bloom 链：每级一张 level + 一张 tmp（可分离模糊的中间结果）
    for (const t of this.bloomLevels) disposeRenderTarget(gl, t)
    for (const t of this.bloomTmps) disposeRenderTarget(gl, t)
    this.bloomLevels = []
    this.bloomTmps = []
    let cw = Math.max(1, Math.floor(w / 2))
    let ch = Math.max(1, Math.floor(h / 2))
    for (let i = 0; i < BLOOM_LEVELS; i++) {
      this.bloomLevels.push(
        createRenderTarget(gl, cw, ch, this.rtInternal, this.rtFormat, this.rtType),
      )
      this.bloomTmps.push(
        createRenderTarget(gl, cw, ch, this.rtInternal, this.rtFormat, this.rtType),
      )
      cw = Math.max(1, Math.floor(cw / 2))
      ch = Math.max(1, Math.floor(ch / 2))
    }
  }

  /**
   * 渲染一帧。
   * @param time 视觉时间（秒），由调用方按帧间隔累加，暂停时以 0.25× 推进
   * @param audio 音频特征；M1 传 SILENT_AUDIO
   * @param yaw 水平姿态角（弧度），由拖拽旋转 / 切歌转场驱动
   * @param pitch 垂直姿态角（弧度），由拖拽旋转 / 切歌转场驱动
   */
  render(time: number, audio: ParticleAudio = SILENT_AUDIO, yaw = 0, pitch = 0): void {
    if (this.disposed || !this.scene) return
    const gl = this.gl
    const P = this.params
    const W = this.pxW
    const H = this.pxH
    let calls = 0

    mat4Perspective(this.mProj, P.fov, W / H, 0.1, 200)
    mat4View(this.mView, P.cameraZ, P.cloudLift)
    mat4Model(this.mModel, yaw, pitch)

    // 一格世界尺寸在屏幕上的像素数。⚠️ 必须用**设备像素**（H），
    // 用 CSS 高度时 DPR=2 的机器上点只有应有的一半大，满屏都是网格缝。
    const pxPerWorld = H / (2 * Math.tan((P.fov * Math.PI) / 360) * P.cameraZ)
    const cellPx = this.cloudStep * pxPerWorld

    // ── 场景 ──
    bindTarget(gl, this.scene, W, H)
    gl.disable(gl.DEPTH_TEST)
    gl.disable(gl.BLEND)
    gl.clearColor(0, 0, 0, 1)
    gl.clear(gl.COLOR_BUFFER_BIT)

    // 背景
    if (this.progBg && this.quadVao) {
      const [br, bg, bb] = this.palette.base
      const [pr, pg, pb] = this.palette.primary
      this.progBg.use().v3('uBase', br, bg, bb).v3('uPrimary', pr, pg, pb).v2('uRes', W, H)
      this.drawQuad(this.scene)
      calls++
    }

    // 星空（加性混合，画在点云之前 —— 点云半透明，星光从缝隙里透出来）
    const starN = Math.min(P.starCount, STAR_MAX)
    if (starN > 0 && this.progStar && this.starVao) {
      const [pr, pg, pb] = this.palette.primary
      const [ar, ag, ab] = this.palette.accent
      gl.enable(gl.BLEND)
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE)
      this.progStar
        .use()
        .m4('uProj', this.mProj)
        .m4('uView', this.mView)
        .f('uTime', time)
        .f('uCameraZ', P.cameraZ)
        .f('uStarPx', 5.0 * (H / 900))
        .f('uHigh', audio.high)
        .v3('uC1', 1, 1, 1)
        .v3('uC2', pr, pg, pb)
        .v3('uC3', ar, ag, ab)
      gl.bindVertexArray(this.starVao)
      gl.drawArrays(gl.POINTS, 0, starN)
      gl.bindVertexArray(null)
      gl.disable(gl.BLEND)
      calls++
    }

    // 封面点云（alpha 混合，不开深度测试）
    if (this.progCover && this.cloudVao && this.cloudCount > 0) {
      const [pr, pg, pb] = this.palette.primary
      gl.enable(gl.BLEND)
      // 点云已按亮度由远到近排序，按顺序叠即可得到正确遮挡（见 coverPoints.ts）
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
      this.progCover
        .use()
        .m4('uProj', this.mProj)
        .m4('uView', this.mView)
        .m4('uModel', this.mModel)
        .f('uTime', time)
        .f('uCameraZ', P.cameraZ)
        .f('uCellPx', cellPx)
        .f('uPointSizeMul', P.pointSizeMul)
        .f('uReliefDepth', P.reliefDepth)
        .f('uThickness', P.thickness)
        .f('uWaveAmp', P.waveAmp)
        .f('uWaveSpeed', P.waveSpeed)
        .f('uEdgeRoughness', P.edgeRoughness)
        .f('uFogDensity', P.fogDensity)
        .f('uCoverAlpha', P.coverAlpha)
        .f('uBrightness', P.brightness)
        .f('uHalfW', this.cloudHalf)
        .f('uHalfH', this.cloudHalf)
        .f('uRms', audio.rms)
        .f('uLow', audio.low)
        .f('uOnset', audio.onset)
        .f('uFade', 1)
        .v3('uPrimary', pr, pg, pb)
      gl.bindVertexArray(this.cloudVao)
      gl.drawArrays(gl.POINTS, 0, this.cloudCount)
      gl.bindVertexArray(null)
      gl.disable(gl.BLEND)
      calls++
    }

    // ── Bloom ──
    const bloomOn = P.bloomStrength > 0 && this.bloomLevels.length === BLOOM_LEVELS
    if (bloomOn) calls += this.runBloom(P.bloomThreshold)

    // ── 合成到屏幕 ──
    if (this.progComposite && this.quadVao) {
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, this.scene.tex)
      gl.activeTexture(gl.TEXTURE1)
      // 关闭 Bloom 时绑 scene 占位：着色器里强度为 0 不会采样，但绑定不能是 null
      gl.bindTexture(gl.TEXTURE_2D, bloomOn ? this.bloomLevels[0].tex : this.scene.tex)
      this.progComposite
        .use()
        .i('uScene', 0)
        .i('uBloom', 1)
        .f('uBloomStrength', bloomOn ? P.bloomStrength : 0)
      this.drawQuad(null)
      // 复位到 0 号单元：否则下一次 bindTexture 会落到 1 号，纹理全错位
      gl.activeTexture(gl.TEXTURE0)
      calls++
    }

    this.lastDrawCalls = calls
  }

  /** Bloom 链：返回 draw call 数 */
  private runBloom(threshold: number): number {
    const gl = this.gl
    const L = this.bloomLevels.length
    let calls = 0

    // 亮度提取 → levels[0]（半分辨率）
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, this.scene?.tex ?? null)
    this.progBright?.use().i('uTex', 0).f('uThreshold', threshold)
    this.drawQuad(this.bloomLevels[0])
    calls++

    // 逐级降采样
    for (let i = 1; i < L; i++) {
      const src = this.bloomLevels[i - 1]
      gl.bindTexture(gl.TEXTURE_2D, src.tex)
      this.progDown
        ?.use()
        .i('uTex', 0)
        .v2('uTexel', 1 / src.w, 1 / src.h)
      this.drawQuad(this.bloomLevels[i])
      calls++
    }

    // 每级可分离高斯：水平写进 tmp，垂直写回 level
    for (let i = 0; i < L; i++) {
      const lv = this.bloomLevels[i]
      gl.bindTexture(gl.TEXTURE_2D, lv.tex)
      this.progBlur
        ?.use()
        .i('uTex', 0)
        .v2('uDir', 1 / lv.w, 0)
      this.drawQuad(this.bloomTmps[i])
      gl.bindTexture(gl.TEXTURE_2D, this.bloomTmps[i].tex)
      this.progBlur
        ?.use()
        .i('uTex', 0)
        .v2('uDir', 0, 1 / lv.h)
      this.drawQuad(lv)
      calls += 2
    }

    // 上采样加法叠加：小图 → 上一级
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.ONE, gl.ONE)
    for (let i = L - 1; i > 0; i--) {
      const src = this.bloomLevels[i]
      gl.bindTexture(gl.TEXTURE_2D, src.tex)
      this.progUp
        ?.use()
        .i('uTex', 0)
        .v2('uTexel', 1 / src.w, 1 / src.h)
      this.drawQuad(this.bloomLevels[i - 1])
      calls++
    }
    gl.disable(gl.BLEND)

    return calls
  }

  /** 画一个全屏三角形到目标（null = 默认帧缓冲） */
  private drawQuad(target: RenderTarget | null): void {
    const gl = this.gl
    bindTarget(gl, target, this.pxW, this.pxH)
    gl.bindVertexArray(this.quadVao)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
    gl.bindVertexArray(null)
  }

  /**
   * 释放所有 GL 资源。**必须可重复调用**：React StrictMode 下开发环境会
   * mount → unmount → mount，dispose 抛错会直接白屏。
   */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    const gl = this.gl
    disposeRenderTarget(gl, this.scene)
    this.scene = null
    for (const t of this.bloomLevels) disposeRenderTarget(gl, t)
    for (const t of this.bloomTmps) disposeRenderTarget(gl, t)
    this.bloomLevels = []
    this.bloomTmps = []
    if (this.cloudVao) gl.deleteVertexArray(this.cloudVao)
    if (this.starVao) gl.deleteVertexArray(this.starVao)
    if (this.quadVao) gl.deleteVertexArray(this.quadVao)
    if (this.cloudVbo) gl.deleteBuffer(this.cloudVbo)
    if (this.starVbo) gl.deleteBuffer(this.starVbo)
    this.cloudVao = null
    this.starVao = null
    this.quadVao = null
    this.cloudVbo = null
    this.starVbo = null
    this.progBg?.dispose()
    this.progStar?.dispose()
    this.progCover?.dispose()
    this.progBright?.dispose()
    this.progDown?.dispose()
    this.progBlur?.dispose()
    this.progUp?.dispose()
    this.progComposite?.dispose()
    this.progBg = null
    this.progStar = null
    this.progCover = null
    this.progBright = null
    this.progDown = null
    this.progBlur = null
    this.progUp = null
    this.progComposite = null
    this.cloudCount = 0
  }
}

/**
 * 生成星空点。
 *
 * ⚠️ 用「相机前方的扁盒」而不是球壳：fov 34° 时可见锥体只占整个球面立体角约 1.9%，
 * 2000 颗球壳星里落进画面的不到 40 颗，再被距离衰减掉一半 —— 结果是
 * 「星空参数调到 3000 也看不见一颗星」。扁盒分布下可见数才与参数成正比。
 */
function buildStarField(): Float32Array {
  const data = new Float32Array(STAR_MAX * STAR_FLOATS)
  for (let i = 0; i < STAR_MAX; i++) {
    const o = i * STAR_FLOATS
    // 盒子的 xy 范围要贴着视锥：z=-46 处视锥半径约 14，xy 取 ±22/±16 时
    // 落在视锥内的比例约 15%（1400 颗里约 200 颗可见）；取 ±34/±24 会掉到 3%，
    // 屏幕上只剩零星几颗，看起来像没开星空。
    data[o] = (Math.random() * 2 - 1) * 22
    data[o + 1] = (Math.random() * 2 - 1) * 16
    data[o + 2] = 6 - Math.random() * 52
    data[o + 3] = Math.random()
    data[o + 4] = Math.random()
  }
  return data
}

/**
 * 从点云里粗提调色板：平均色做底、饱和度高的那部分做强调色。
 *
 * 为什么不用 `colorEngine.extractPalette`：那个函数要从 URL 再取一次图（有网络与
 * CORS 依赖），而点云里已经有全部像素信息了，白扫一遍 48k 点只要几毫秒，还省一次请求。
 */
function computePalette(cloud: CoverCloud): Palette {
  const d = cloud.data
  const n = cloud.count
  let ar = 0
  let ag = 0
  let ab = 0
  let pr = 0
  let pg = 0
  let pb = 0
  let pn = 0
  for (let i = 0; i < n; i++) {
    const o = i * CLOUD_FLOATS
    const r = d[o + 3]
    const g = d[o + 4]
    const b = d[o + 5]
    ar += r
    ag += g
    ab += b
    const mx = Math.max(r, g, b)
    const mn = Math.min(r, g, b)
    // 线性空间里 0.02 已经很暗了；饱和度用 (max-min)/max 近似
    if (mx > 0.02 && (mx - mn) / mx > 0.35) {
      pr += r
      pg += g
      pb += b
      pn++
    }
  }
  if (n === 0) return FALLBACK_PALETTE
  const mr = ar / n
  const mg = ag / n
  const mb = ab / n
  // 强调色：没有足够饱和的样本时，用平均色提亮一档兜底
  const hasAccent = pn > n * 0.02
  const cr = hasAccent ? pr / pn : mr * 1.6 + 0.02
  const cg = hasAccent ? pg / pn : mg * 1.6 + 0.02
  const cb = hasAccent ? pb / pn : mb * 1.6 + 0.02
  return {
    base: [mr * 0.55, mg * 0.55, mb * 0.55],
    primary: [cr, cg, cb],
    accent: [
      Math.min(1, cr * 1.35 + 0.1),
      Math.min(1, cg * 1.35 + 0.1),
      Math.min(1, cb * 1.35 + 0.1),
    ],
  }
}
