// 空间音频的「轨迹数学」层：相位 → 声源坐标 / 声像值的纯计算，不碰任何 AudioNode。
//
// 为什么单独拆出来：轨迹形状是「两种模式到底有没有区别」的唯一判据，而它此前埋在
// FxChain 的采样循环里，只能靠耳朵验证。抽成纯函数以后，`fx:verify` 可以在 Node 里
// 直接断言「旋转一定有俯仰、环绕一定走展宽、两者不许再退化成同一条曲线」，
// 不需要起浏览器渲染音频。
//
// 历史问题（本次修正）：旋转与环绕的方位角原本分别是 `a = rate·t` 与
// `a = sin(rate·t)·60°`——同一个角速度、同一个周期（rate=0.7 时都是 8.98s），
// 而 `sin(60°·sin u)` 与 `sin u` 都是奇函数、形状近似成正比，实测横向位移
// **相关系数 0.999**。人耳判断水平方位主要就靠横向位移，于是两种模式听感一致，
// 差别只剩「旋转有一半时间在脑后、被 HRTF 渲染成闷+居中」。
//
// 修正方向不是调幅度（0.999 → 0.98 依然听不出），而是换维度：
//   旋转 → 给轨道加**俯仰**（前后混淆靠高度差打破），仍是「一个声源绕头」
//   环绕 → 不再走 HRTF 单源，改成「立体声展宽 + 慢速声像摆动」，是「声场包住人」
import type { SpatialMode } from './fxPresets'

/**
 * 旋转轨道倾角（弧度）：轨道平面绕左右轴倾斜。
 *
 * 正前方抬高、脑后压低 —— 这一步是「3D」能不能被听出来的关键。HRTF 在水平面上
 * 对正前/正后几乎是同一个响应（锥形混淆），纯水平圆听起来只是「左右晃」；
 * 一旦轨道有高度差，前后就靠俯仰分开，听感才是「绕着脑袋转」。
 * 30° 时高度幅度 = sin30° = 0.5 个半径，足够明确又不至于像「天上飞」。
 */
export const SPATIAL_TILT = (30 * Math.PI) / 180

/** 环绕的声像摆幅（StereoPanner 的 pan 峰值，0..1） */
export const SURROUND_PAN = 0.85

/**
 * 环绕声像的「端点停顿」指数：<1 表示过中线快、到两端慢。
 *
 * 这是环绕与旋转在**节奏**上的区别：旋转是匀速绕圈（角速度恒定），环绕是
 * 「推过去 → 在边上停一下 → 推回来」。两条轨迹的横向相关度因此显著下降。
 */
export const SURROUND_DWELL = 0.55

/**
 * 环绕的展宽倍数（M/S 里的 S 增益；1 = 原样）。
 *
 * 1.5 是听感与安全的折中：再大就明显「中间空了」（人声变薄），再小听不出包围感。
 * 展宽后由 `widenTrim` 补偿响度，避免一开环绕整体变响。
 */
export const SURROUND_WIDTH = 1.5

export interface OrbitPoint {
  x: number
  y: number
  z: number
}

/** 保号幂函数：把正弦两端「压平」，形成到边停一下的节奏 */
export function dwell(s: number): number {
  const m = Math.min(1, Math.abs(s))
  return Math.sign(s) * Math.pow(m, SURROUND_DWELL)
}

/**
 * 相位 → 声源坐标（半径 1）。
 *
 * 约定：**0 = 正前方，正值往右**。PannerNode 默认听者面向 -z、右手边 +x，
 * 所以正前方是 z = -1，正右方是 x = +1。倾斜后 z 会整体收窄 cos(倾斜角)。
 *
 * 环绕模式不走 HRTF（它的运动由声像完成），这里只返回一个静态的正前方位置，
 * 让 panner 保持「合法但不出声」的状态，切换模式时不必重建节点。
 */
export function orbitPoint(mode: SpatialMode, phase: number, radius = 1): OrbitPoint {
  if (mode === 'surround') return { x: 0, y: 0, z: -radius }
  const cos = Math.cos(phase)
  return {
    x: Math.sin(phase) * radius,
    y: cos * Math.sin(SPATIAL_TILT) * radius,
    z: -cos * Math.cos(SPATIAL_TILT) * radius,
  }
}

/** 环绕的声像值（-1..1）。phase 是摆动相位，一个 2π 是「一来回」 */
export function surroundPan(phase: number): number {
  return SURROUND_PAN * dwell(Math.sin(phase))
}

/**
 * 展宽后的响度补偿：按「左右声道不相关」推导。
 *
 * outL = 0.5(1+w)L + 0.5(1-w)R，能量 = ((1+w)² + (1-w)²)/4 × p = (1+w²)/2 × p，
 * 所以补偿 1/√((1+w²)/2)。w=1 时恰为 1（恒等无需补偿）。
 */
export function widenTrim(width: number): number {
  return 1 / Math.sqrt((1 + width * width) / 2)
}
