/**
 * 粒子空间的空间姿态：yaw / pitch 的**唯一真源**。
 *
 * 设计要点（对应 docs/粒子空间方案.md §6.12）：
 *  · 只有这一份状态。每帧在 rAF 里步进一次阻尼，然后把同一帧的同一个数分发给
 *    WebGL（uModel 矩阵）和 DOM 歌词（--ps-yaw / --ps-pitch）。两个消费方读的是
 *    同一帧同一个值，天然零相位差。
 *  · 用弹簧阻尼而不是线性插值：快速甩动鼠标后松手，画面会带一点过冲滑行再停住，
 *    线性插值只会「匀速追上」，看起来死板。
 *  · 单位一律**弧度**（给 WebGL 用），写 CSS 时由调用方转成 deg。
 */

/** 角度→弧度 */
export const DEG = Math.PI / 180

/** 弹簧刚度：越大越跟手 */
export const POSE_STIFFNESS = 46
/** 阻尼系数：越大越不甩过头 */
export const POSE_DAMPING = 9.6

export interface Pose {
  /** 当前水平角（rad，正值 = 右侧远离观察者） */
  yaw: number
  /** 当前俯仰角（rad，正值 = 顶边远离观察者 = 视点在物体上方俯视） */
  pitch: number
  /** 水平角速度（rad/s） */
  vy: number
  /** 俯仰角速度（rad/s） */
  vp: number
  /** 目标水平角（rad） */
  ty: number
  /** 目标俯仰角（rad） */
  tp: number
}

export function createPose(): Pose {
  return { yaw: 0, pitch: 0, vy: 0, vp: 0, ty: 0, tp: 0 }
}

/**
 * 按鼠标位置设置目标角。
 *
 * 两个方向必须用**同一个模型**（视点跟随鼠标），否则一轴跟手、一轴反向，手感明显别扭：
 *  · 鼠标右移 → 视点右移 → 点云右侧远离（yaw 正）
 *  · 鼠标上移 → 视点上移 → 从上方俯视 → 点云顶边远离（pitch 正）
 * 所以 pitch 取 ny 的**相反数**：ny 向下为正，鼠标上移时 ny<0，取反后 pitch>0。
 *
 * @param nx 鼠标水平归一化位置，-1（左）~ 1（右）
 * @param ny 鼠标垂直归一化位置，-1（上）~ 1（下）
 * @param invert 一次性翻转两个方向（「倾斜反向」开关）；**必须两个轴一起翻**
 */
export function aimPose(
  pose: Pose,
  nx: number,
  ny: number,
  yawMaxDeg: number,
  pitchMaxDeg: number,
  invert = false,
): void {
  const sgn = invert ? -1 : 1
  // 不做合成角限制：单轴 50~60° 时封面只是被压扁（形状还在），
  // 而两轴同时拉满（合成 ≈78°）会斜切变形 —— 那是透视的必然结果，不是 bug。
  // 试过把合成角夹到 65°，对角确实好一点，但单轴也被一起削弱，得不偿失。
  pose.ty = sgn * Math.max(-1, Math.min(1, nx)) * yawMaxDeg * DEG
  pose.tp = -sgn * Math.max(-1, Math.min(1, ny)) * pitchMaxDeg * DEG
}

/** 鼠标移出舞台：目标回正面。注意「停住不动」时**不**回正，只有移出才回 */
export function releasePose(pose: Pose): void {
  pose.ty = 0
  pose.tp = 0
}

/**
 * 切歌转场：让新封面从侧倾姿态入场，由弹簧自然拉回目标角。
 * 对应酷狗的 `preCoverRotateY` + FadeOut-FadeIn。
 * @param seq 递增序号，用来左右交替（不要每次都从同一边进）
 */
export function kickPose(pose: Pose, seq: number, yawDeg = 25): void {
  pose.yaw = (seq % 2 === 0 ? -1 : 1) * yawDeg * DEG
  pose.vy = 0
  pose.pitch *= 0.3
  pose.vp = 0
}

/**
 * 步进弹簧阻尼（半隐式欧拉 + 子步）。
 *
 * 必须切子步：dt 被调用方夹到 0.1s 时，单步积分（ω·dt ≈ 0.65）会发散、画面抖成筛子。
 * 子步上限 6，保证每步 dt ≤ 0.017s。
 */
export function stepPose(
  pose: Pose,
  dt: number,
  stiffness = POSE_STIFFNESS,
  damping = POSE_DAMPING,
): void {
  if (dt <= 0) return
  const steps = Math.min(6, Math.max(1, Math.ceil(dt / 0.012)))
  const h = dt / steps
  for (let i = 0; i < steps; i++) {
    pose.vy += ((pose.ty - pose.yaw) * stiffness - pose.vy * damping) * h
    pose.yaw += pose.vy * h
    pose.vp += ((pose.tp - pose.pitch) * stiffness - pose.vp * damping) * h
    pose.pitch += pose.vp * h
  }
}

// ────────────────────────────────────────────────────────────────────────────
// 拖拽旋转 + 惯性甩动
// ────────────────────────────────────────────────────────────────────────────

/** 拖拽灵敏度：指针每移动 1px 对应多少度。0.28°/px 时拖满 200px 约 56° */
export const DRAG_DEG_PER_PX = 0.28

/** 惯性角速度上限（rad/s）：约 460°/s，再快就是「甩飞」了 */
const MAX_FLING = 8
/** 惯性衰减系数（1/s）：越大停得越快 */
const FLING_DECAY = 2.8
/** 低于这个角速度就认为停了，直接归零，避免无限小的尾巴一直跑 */
const FLING_EPS = 0.006

function clampRad(v: number, limit: number): number {
  return Math.max(-limit, Math.min(limit, v))
}

/**
 * 拖拽旋转：按指针位移累加角度。
 *
 * 方向遵循「抓住封面拖」的直觉：
 *  · 指针右移 → 封面绕 Y 轴右转（右侧远离，yaw 正）
 *  · 指针下移 → 封面顶部朝观察者倾（pitch 负，因为 pitch 正 = 顶边远离）
 * 角度夹在 ±max，避免拖过头转成一条线。
 */
export function dragPose(
  pose: Pose,
  dxPx: number,
  dyPx: number,
  yawMaxDeg: number,
  pitchMaxDeg: number,
): void {
  const d = DRAG_DEG_PER_PX * DEG
  pose.yaw = clampRad(pose.yaw + dxPx * d, yawMaxDeg * DEG)
  pose.pitch = clampRad(pose.pitch - dyPx * d, pitchMaxDeg * DEG)
  // 目标跟随当前角：否则弹簧会把刚拖到的位置又拉回鼠标映射的目标
  pose.ty = pose.yaw
  pose.tp = pose.pitch
}

/** 记录一次拖拽的角速度（用于松手后的惯性）。dt 单位秒 */
export function trackFling(pose: Pose, dYaw: number, dPitch: number, dt: number): void {
  if (dt <= 0 || dt > 0.12) return
  pose.vy = Math.max(-MAX_FLING, Math.min(MAX_FLING, dYaw / dt))
  pose.vp = Math.max(-MAX_FLING, Math.min(MAX_FLING, dPitch / dt))
}

/**
 * 惯性滑行：纯速度积分 + 指数衰减，**不走弹簧**。
 *
 * 为什么不用 stepPose：弹簧会把角度拉向 `ty`，而甩动结束后应该「停在被甩到的地方」，
 * 不是弹回原位。所以这里每帧把 `ty/tp` 同步成当前角，速度衰减到阈值以下就归零。
 *
 * @returns 是否还在滑行（false = 已经停下）
 */
export function applyInertia(
  pose: Pose,
  dt: number,
  yawMaxDeg: number,
  pitchMaxDeg: number,
): boolean {
  if (Math.abs(pose.vy) < FLING_EPS && Math.abs(pose.vp) < FLING_EPS) {
    pose.vy = 0
    pose.vp = 0
    return false
  }
  pose.yaw = clampRad(pose.yaw + pose.vy * dt, yawMaxDeg * DEG)
  pose.pitch = clampRad(pose.pitch + pose.vp * dt, pitchMaxDeg * DEG)
  const k = Math.exp(-dt * FLING_DECAY)
  pose.vy *= k
  pose.vp *= k
  pose.ty = pose.yaw
  pose.tp = pose.pitch
  return true
}

/** 双击回正：角度与速度全部归零，交回给「悬停跟随」模式 */
export function resetPose(pose: Pose): void {
  pose.yaw = 0
  pose.pitch = 0
  pose.vy = 0
  pose.vp = 0
  pose.ty = 0
  pose.tp = 0
}
