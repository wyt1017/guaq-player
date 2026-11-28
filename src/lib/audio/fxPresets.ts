// 音效引擎的「常量与预设」数据层（纯数据，不碰任何 AudioNode）。
//
// 分工：
//   本文件       类型定义、10 段 EQ 频点表、酷狗风格预设的参数数据（纯值）
//   fxChain.ts   把这些参数翻译成 Web Audio 节点
//   useFxSettings.ts  状态 / 持久化 / 用户编辑
//
// 命名口径：受浏览器物理声道限制，Web Audio 一般输出立体声、无法保证真 5.1，
// 故把「5.1 全景」实现为 HRTF 环绕听感，界面统一称「环绕」。

/** 空间音频工作方式 */
export type SpatialMode = 'off' | 'rotate' | 'reverse' | 'surround'

/**
 * 预设标识；用户手动改任意参数后落到 'custom'。
 *
 * 注意：这里**没有**「环绕」和「反向旋转」。这两个名字都属于空间区的模式，
 * 放在预设里会形成「同名两处、谁管谁」的困惑（用户实测就误以为两者冲突）。
 * 预设保留的是「音色为主、顺带开个空间」的组合：3D 丽音 = 高频提亮 + 旋转。
 * 纯空间切换一律走空间区。
 */
export type FxPresetId = 'flat' | 'bass' | 'threeD' | 'vinyl' | 'custom'

/**
 * 一组预设的**音色**参数（总开关 enabled 不属于预设，单独控制）。
 *
 * 空间是独立维度：`spatial` / `spatialRate` 为可选，**缺省表示「不动用户当前的
 * 空间设置」**。只有那些本身就以空间为卖点的预设（3D 丽音 / 环绕 / 反向旋转）
 * 以及「原音」（语义上是全部归零）才显式声明。这样「黑胶唱片 + 3D 旋转」这类
 * 组合不会被点一次预设就打回原形。
 */
export interface FxPresetData {
  /** 10 段 EQ 增益，单位 dB，顺序与 EQ_FREQS 对齐 */
  eq: number[]
  /** 超重低音强度 0..1（映射到 0..+12dB 的 lowshelf） */
  bass: number
  /** 混响湿声比例 0..1（0=纯干声） */
  reverb: number
  /** 混响尾音时长（秒），决定房间大小 */
  reverbDecay: number
  /** 空间音频模式；缺省 = 保留用户当前选择 */
  spatial?: SpatialMode
  /** 声源旋转角速度（弧度/秒），缺省沿用当前值 */
  spatialRate?: number
}

// ── 10 段图形 EQ 频点（十倍频程分布，覆盖 31Hz~16kHz） ──
export const EQ_FREQS = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000] as const
export const EQ_BAND_COUNT = EQ_FREQS.length
/** 单段最大提升/衰减（dB） */
export const EQ_GAIN_MAX = 12
/** peaking 段 Q 值 */
export const EQ_Q = 1

/** 超重低音 lowshelf 中心频率（Hz）与最大增益（dB） */
export const BASS_FREQ = 80
export const BASS_GAIN_MAX = 12

/** 空间旋转默认角速度（弧度/秒）：约 9 秒绕一圈，能听出方位移动又不至于转晕 */
export const DEFAULT_SPATIAL_RATE = 0.7
/** 环绕速度可调范围（弧度/秒）。0.1 ≈ 63 秒一个来回，2.5 ≈ 2.5 秒，两端都在可听辨范围内 */
export const SPATIAL_RATE_MIN = 0.1
export const SPATIAL_RATE_MAX = 2.5

// ── 预设参数 ──
const zeroEq = (): number[] => new Array<number>(EQ_BAND_COUNT).fill(0)

export const FX_PRESETS: Record<Exclude<FxPresetId, 'custom'>, FxPresetData> = {
  // 原音 = 全部归零，所以它是唯一显式关空间的「非空间预设」
  flat: {
    eq: zeroEq(),
    bass: 0,
    reverb: 0,
    reverbDecay: 1,
    spatial: 'off',
    spatialRate: DEFAULT_SPATIAL_RATE,
  },
  // ↓ 纯音色：不声明 spatial，点它不会动用户当前的空间设置
  bass: {
    // 低频逐级抬升，配合独立重低音与链尾 limiter 防爆音
    eq: [5, 4, 3, 1, 0, 0, 0, 0, 0, 0],
    bass: 0.8,
    reverb: 0,
    reverbDecay: 1,
  },
  vinyl: {
    // 高频滚降模拟老唱片暗声 + 短暖混响 + 轻微低频加厚
    eq: [2, 1, 0, 0, 0, 0, 0, -1, -2, -3],
    bass: 0.15,
    reverb: 0.22,
    reverbDecay: 0.8,
  },
  // ↓ 空间型预设：本身就以「绕头/包围」为卖点，因此显式声明空间
  threeD: {
    // 高频提亮「空气感」+ 慢速 HRTF 旋转 + 一点空间混响
    eq: [0, 0, 0, 0, 0, 0, 1, 2, 2, 3],
    bass: 0,
    reverb: 0.12,
    reverbDecay: 0.9,
    spatial: 'rotate',
    spatialRate: 0.35,
  },
}

// ── 预设展示元数据（UI 用） ──
// hint 同时用于按钮 title 与面板底部说明，得写明「动不动空间」——
// 这是音色/空间拆分后用户唯一需要知道的差别（实测最容易困惑的点）。
export const FX_PRESET_META: {
  id: Exclude<FxPresetId, 'custom'>
  label: string
  hint: string
}[] = [
  { id: 'flat', label: '原音', hint: '关闭全部效果（含空间）' },
  { id: 'bass', label: '超重低音', hint: '低频增强（纯音色）' },
  { id: 'threeD', label: '3D丽音', hint: '高频提亮 + 3D 旋转' },
  { id: 'vinyl', label: '黑胶唱片', hint: '暖声短混响（纯音色）' },
]

export const SPATIAL_LABEL: Record<SpatialMode, string> = {
  off: '关闭',
  rotate: '3D 旋转',
  reverse: '反向旋转',
  surround: '环绕',
}

/**
 * 各模式「到底做了什么」的一句话说明（按钮 title）。
 *
 * 写这么具体是因为三个模式曾经听感几乎一致：旋转与环绕的横向位移相关系数达 0.999
 * （同一个周期、同一条正弦），用户反馈「没区别」。现在它们改成了两个不同维度的事，
 * 说明里必须点出来——否则用户没有理由相信它们不一样。
 */
export const SPATIAL_HINT: Record<SpatialMode, string> = {
  off: '原样立体声，不做空间处理',
  rotate: '一个声源绕头旋转，轨道倾斜（能听出上下与前后）',
  reverse: '同上，方向相反',
  surround: '声场展宽 + 左右慢摆，靠宽度包围，不做定位移动',
}
