/**
 * 粒子空间（Particle Space）的公共类型与顶点布局常量。
 *
 * 顶点缓冲是**交错布局**（一个 Float32Array 里逐点排 11 个 float）：
 *   pos(3) | color(3, 线性) | size(1) | phase(1) | grad(1) | lum(1, sRGB) | subject(1)
 *
 * 为什么 color 和 lum 各存一份：color 已经做了 pow(2.2) 线性化（送进 shader 直接当线性颜色用），
 * 而浮雕阈值是按 sRGB 语义定的（0.48）。若用线性颜色反算亮度，sRGB 0.5 的中调只有 0.21，
 * 会全部落到阈值下方 —— 浮雕整片塌陷、只剩白色高光。详见 docs/粒子空间方案.md §6.2。
 */

/** 每点 float 数 */
export const CLOUD_FLOATS = 11

/** 每点字节数（交错步长） */
export const CLOUD_STRIDE = CLOUD_FLOATS * 4

/** 顶点属性位置：必须与 shaders.ts 里的 layout(location = N) 一一对应 */
export const CLOUD_ATTR = {
  pos: 0,
  color: 1,
  size: 2,
  phase: 3,
  grad: 4,
  lum: 5,
  subject: 6,
} as const

/**
 * 属性描述表：`[location, 分量数, 字节偏移]`。
 * 抽成表是为了让 renderer 用循环配置 VAO，避免「加了一个属性却忘了写 vertexAttribPointer」
 * 这类只有跑起来才发现的错误。
 */
export const CLOUD_ATTRS: ReadonlyArray<readonly [number, number, number]> = [
  [CLOUD_ATTR.pos, 3, 0],
  [CLOUD_ATTR.color, 3, 12],
  [CLOUD_ATTR.size, 1, 24],
  [CLOUD_ATTR.phase, 1, 28],
  [CLOUD_ATTR.grad, 1, 32],
  [CLOUD_ATTR.lum, 1, 36],
  [CLOUD_ATTR.subject, 1, 40],
]

/** 一份可上传的封面点云 */
export interface CoverCloud {
  /** 交错顶点缓冲（已按亮度由远到近排序，见 coverPoints.ts 的说明） */
  data: Float32Array
  /** 点数 */
  count: number
  /** 采样网格边长（画质切换时用于判断是否需要重建） */
  grid: number
  /** 封面在世界空间里的半边长 */
  half: number
  /** 相邻点的世界间距 = 2·half / (grid - 1) */
  step: number
}

/** 渲染参数（M0 只用得到静态几何相关的几项，音频/姿态在 M1/M2 接进来） */
export interface ParticleParams {
  /** 透视视场角（度） */
  fov: number
  /** 相机到封面平面的距离（世界单位） */
  cameraZ: number
  /** 封面世界边长 */
  coverSize: number
  /** 点云整体上抬量：底部要留给歌词与控制条 */
  cloudLift: number
  /** 水波振幅 */
  waveAmp: number
  /** 水波速度 */
  waveSpeed: number
  /** 亮度浮雕深度 */
  reliefDepth: number
  /** 每点 z 抖动幅度，给点云「体积」 */
  thickness: number
  /** 边缘散射强度 */
  edgeRoughness: number
  /** 点尺寸系数：1.0 时点刚好相切，>1 会重叠成色块 */
  pointSizeMul: number
  /** 封面点透明度（0–1） */
  coverAlpha: number
  /** 距离雾浓度（已按相机平面归一） */
  fogDensity: number
  /** 整体亮度 */
  brightness: number
  /** 星空点数（0 关闭） */
  starCount: number
  /** Bloom 强度（0 关闭） */
  bloomStrength: number
  /** Bloom 亮度提取阈值：太低会让中调也溢光，整幅泛白 */
  bloomThreshold: number
  /** 鼠标水平最大倾角（度） */
  yawMax: number
  /** 鼠标垂直最大倾角（度） */
  pitchMax: number
}

/**
 * 默认值取自实测调优（docs/粒子空间方案.md §5.4），**不是**酷狗 param.json 的原始值。
 * 原值（pointSizeMul 1.25、reliefDepth 2.0、cameraZ 17、fov 30）照搬会糊成马赛克。
 */
export const DEFAULT_PARAMS: ParticleParams = {
  fov: 34,
  cameraZ: 15,
  coverSize: 6.6,
  cloudLift: 0.42,
  waveAmp: 0.68,
  waveSpeed: 2.04,
  reliefDepth: 3.6,
  thickness: 0.55,
  edgeRoughness: 0.65,
  pointSizeMul: 1.0,
  coverAlpha: 1.0,
  fogDensity: 0.011,
  brightness: 1.2,
  starCount: 1400,
  bloomStrength: 0.5,
  bloomThreshold: 0.78,
  // 水平 60°：能明显看出立体，但再大就会把封面拉成一条斜线。
  // 垂直 50°：用户要求「上下也要能明显翻起来」。
  // 两轴叠加后的等效角 ≈ atan(√(tan²60 + tan²50)) ≈ 71°，点云会被明显压扁但形状还在；
  // 再往上（60/60 = 76°）就会彻底散架（实测见 docs/粒子空间M3-倾角实测-双60.png）。
  yawMax: 60,
  pitchMax: 50,
}

/** 一帧音频特征（M2 由 readAudioFrame() 提供；M0/M1 传全 0） */
export interface ParticleAudio {
  /** 低频 0–1 */
  low: number
  /** 中频 0–1 */
  mid: number
  /** 高频 0–1 */
  high: number
  /** 均方根响度 0–1 */
  rms: number
  /** 起音强度 0–1 */
  onset: number
}

/** 静音帧：M0/M1 的占位，也让「暂停时衰减到 0」有统一的落点 */
export const SILENT_AUDIO: ParticleAudio = { low: 0, mid: 0, high: 0, rms: 0, onset: 0 }
