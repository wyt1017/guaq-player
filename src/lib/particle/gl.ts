/**
 * 粒子空间的最小 WebGL2 工具集：着色器编译、program 包装、渲染目标、全屏三角形、矩阵。
 *
 * 为什么不用 three.js：这个视图只用得上「点精灵 + 若干全屏后处理 pass」，
 * 引入 ~170KB 的运行时换不来什么，反而要接受第二套渲染范式与版本升级风险。
 * 代价是矩阵和 FBO 得自己写 —— 本文件就是这部分，约 200 行。
 */

/** 一个已链接的 program，带 uniform 名缓存 */
export class GlProgram {
  readonly prog: WebGLProgram
  private readonly gl: WebGL2RenderingContext
  /** uniform 位置缓存：getUniformLocation 每次调用都会走一遍字符串查找，不能每帧调 */
  private readonly locs = new Map<string, WebGLUniformLocation | null>()

  constructor(gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string, tag: string) {
    this.gl = gl
    const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc, tag + '.vert')
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc, tag + '.frag')
    const prog = gl.createProgram()
    gl.attachShader(prog, vs)
    gl.attachShader(prog, fs)
    gl.linkProgram(prog)
    // 链接完立刻 detach + delete：shader 对象本身不再需要，留着只是多占驱动侧资源
    gl.detachShader(prog, vs)
    gl.detachShader(prog, fs)
    gl.deleteShader(vs)
    gl.deleteShader(fs)
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      const log = gl.getProgramInfoLog(prog)
      gl.deleteProgram(prog)
      throw new Error(`[粒子] program 链接失败（${tag}）: ${log}`)
    }
    this.prog = prog
  }

  use(): this {
    this.gl.useProgram(this.prog)
    return this
  }

  /**
   * 取 uniform 位置。名字不存在时返回 null —— 这是**有意**的：
   * WebGL 对 `uniform1f(null, v)` 是静默 no-op，所以可选 uniform（比如某个档位不用的）
   * 不需要在 JS 里判断，少一层分支。
   */
  loc(name: string): WebGLUniformLocation | null {
    let l = this.locs.get(name)
    if (l === undefined) {
      l = this.gl.getUniformLocation(this.prog, name)
      this.locs.set(name, l)
    }
    return l
  }

  f(name: string, v: number): this {
    this.gl.uniform1f(this.loc(name), v)
    return this
  }

  i(name: string, v: number): this {
    this.gl.uniform1i(this.loc(name), v)
    return this
  }

  v2(name: string, x: number, y: number): this {
    this.gl.uniform2f(this.loc(name), x, y)
    return this
  }

  v3(name: string, x: number, y: number, z: number): this {
    this.gl.uniform3f(this.loc(name), x, y, z)
    return this
  }

  m4(name: string, m: Float32Array): this {
    this.gl.uniformMatrix4fv(this.loc(name), false, m)
    return this
  }

  dispose(): void {
    this.gl.deleteProgram(this.prog)
    this.locs.clear()
  }
}

function compileShader(
  gl: WebGL2RenderingContext,
  type: number,
  src: string,
  tag: string,
): WebGLShader {
  const sh = gl.createShader(type)
  if (!sh) throw new Error(`[粒子] 无法创建着色器对象（${tag}）`)
  gl.shaderSource(sh, src)
  gl.compileShader(sh)
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh)
    gl.deleteShader(sh)
    // 编译失败会把整段源码打出来，否则根本不知道是第几行错
    throw new Error(`[粒子] 着色器编译失败（${tag}）: ${log}\n--- 源码 ---\n${src}`)
  }
  return sh
}

/** 渲染目标（离屏 FBO + 颜色纹理） */
export interface RenderTarget {
  tex: WebGLTexture
  fbo: WebGLFramebuffer
  w: number
  h: number
}

/**
 * 建一个离屏渲染目标。
 *
 * 优先 RGBA16F（Bloom 要在高动态范围里做，否则亮部早早截断），
 * 需要 EXT_color_buffer_float；不可用时调用方传 RGBA8 / UNSIGNED_BYTE 退回。
 */
export function createRenderTarget(
  gl: WebGL2RenderingContext,
  w: number,
  h: number,
  internalFormat: number,
  format: number,
  type: number,
): RenderTarget {
  const tex = gl.createTexture()
  if (!tex) throw new Error('[粒子] 无法创建纹理')
  gl.bindTexture(gl.TEXTURE_2D, tex)
  gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, w, h, 0, format, type, null)
  // CLAMP_TO_EDGE 是必须的：NPOT 纹理在 WebGL2 虽然能 REPEAT，但 Bloom 的模糊采样
  // 一旦在边界回绕，屏幕四边会出现一圈「从对面飘过来」的鬼影
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)

  const fbo = gl.createFramebuffer()
  if (!fbo) throw new Error('[粒子] 无法创建 framebuffer')
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0)
  const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER)
  gl.bindFramebuffer(gl.FRAMEBUFFER, null)
  gl.bindTexture(gl.TEXTURE_2D, null)
  if (status !== gl.FRAMEBUFFER_COMPLETE) {
    gl.deleteFramebuffer(fbo)
    gl.deleteTexture(tex)
    throw new Error(`[粒子] framebuffer 不完整: 0x${status.toString(16)}`)
  }
  return { tex, fbo, w, h }
}

export function disposeRenderTarget(gl: WebGL2RenderingContext, rt: RenderTarget | null): void {
  if (!rt) return
  gl.deleteTexture(rt.tex)
  gl.deleteFramebuffer(rt.fbo)
}

/**
 * 全屏三角形：一个 VAO 里只有 3 个顶点，位置由 gl_VertexID 在着色器里算出来。
 *
 * 为什么是三角形不是四边形：四边形要 2 个三角形、中间有一条对角线，某些驱动上
 * 对角线两侧的插值会有细微差异（做 Bloom 时表现为一条几乎看不见的缝）；
 * 三角形铺满整个 NDC，没有内部边界，也少一次顶点。
 */
export function createFullscreenTri(gl: WebGL2RenderingContext): WebGLVertexArrayObject {
  const vao = gl.createVertexArray()
  if (!vao) throw new Error('[粒子] 无法创建 VAO')
  // 不需要任何顶点数据 —— 顶点位置在 shader 里用 gl_VertexID 推出来。
  // 但 WebGL 要求至少绑定一个非空的 VAO 才能 drawArrays，所以这里建一个空 VAO。
  return vao
}

/** 绑定目标（null = 默认帧缓冲）并设置视口 */
export function bindTarget(
  gl: WebGL2RenderingContext,
  rt: RenderTarget | null,
  viewW: number,
  viewH: number,
): void {
  if (rt) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, rt.fbo)
    gl.viewport(0, 0, rt.w, rt.h)
  } else {
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.viewport(0, 0, viewW, viewH)
  }
}

// ────────────────────────────────────────────────────────────────────────────
// 矩阵：全部写入调用方传入的 out，避免每帧新建 Float32Array（rAF 内零分配）
// ────────────────────────────────────────────────────────────────────────────

/** 透视矩阵（列主序） */
export function mat4Perspective(
  out: Float32Array,
  fovDeg: number,
  aspect: number,
  near: number,
  far: number,
): Float32Array {
  const f = 1 / Math.tan((fovDeg * Math.PI) / 360)
  const nf = 1 / (near - far)
  out.fill(0)
  out[0] = f / aspect
  out[5] = f
  out[10] = (far + near) * nf
  out[11] = -1
  out[14] = 2 * far * near * nf
  return out
}

/**
 * 视图矩阵：相机在 +z 轴上，看向原点；`liftY` 把点云整体上抬（底部留给歌词与控制条）。
 *
 * ⚠️ 平移矩阵的 `m[15]` 必须是 1。`Float32Array` 其余位默认是 0，漏掉这一格时
 * 矩阵最后一行是 0，顶点着色器算出的 `clip.w = 0`，**所有顶点被裁掉，而 GL 不报任何错误**。
 * 现象是「背景在、点云和星空全没了」，从现象完全反推不出原因。
 *
 * 上抬放在**视图矩阵**而不是模型矩阵里，是为了让旋转轴心保持在点云自身中心（世界原点），
 * 与 CSS 侧 `transform-origin: 50% 50%` 的语义对齐（见 docs/粒子空间方案.md §6.12）。
 */
export function mat4View(out: Float32Array, cameraZ: number, liftY: number): Float32Array {
  out.fill(0)
  out[0] = 1
  out[5] = 1
  out[10] = 1
  out[13] = liftY
  out[14] = -cameraZ
  out[15] = 1
  return out
}

/**
 * 模型矩阵：`M = Rx(-pitch) · Ry(yaw)`。
 *
 * 与 CSS 的 `rotateX(pitch) rotateY(yaw)` 严格同序同号（CSS 是右乘语义，等价 Rx·Ry）：
 *  · yaw 两边同号 —— CSS `rotateY(+θ)` 让右缘远离，WebGL `Ry(+θ)` 让 (1,0,0) 的 z 变小（远离）。
 *  · pitch 相反 —— CSS 的 y 轴朝下，`rotateX(+θ)` 让顶边远离；WebGL 的 y 轴朝上，
 *    `Rx(+θ)` 让 (0,1,0) 的 z 变大（靠近）。故这里取负。
 * 符号写反的后果是「歌词往后仰、封面往前倾」，两块的上下方向相反。
 */
export function mat4Model(out: Float32Array, yaw: number, pitch: number): Float32Array {
  const cy = Math.cos(yaw)
  const sy = Math.sin(yaw)
  const cp = Math.cos(-pitch)
  const sp = Math.sin(-pitch)
  // 列主序
  out[0] = cy
  out[1] = sp * sy
  out[2] = -cp * sy
  out[3] = 0
  out[4] = 0
  out[5] = cp
  out[6] = sp
  out[7] = 0
  out[8] = sy
  out[9] = -sp * cy
  out[10] = cp * cy
  out[11] = 0
  out[12] = 0
  out[13] = 0
  out[14] = 0
  out[15] = 1
  return out
}
