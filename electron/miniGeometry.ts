// 任务栏快捷播控 · 判定规则（纯函数层）
//
// 为什么要单独一层：停靠判定全是「差一点就静默出错」的几何逻辑——空白格算窄了会
// 压住开始按钮、边距算错了会在任务栏上左右跳、吸附阈值判错了会拖不进去。这类问题
// 不抛异常、类型检查也拦不住，只能靠可复现的断言把守（见 scripts/mini-verify.mjs）。
// 故本文件零 Electron / 零 DOM / 零 IO：输入相同必然输出相同。
//
// 规则口径对齐汽水音乐 3.7.0（src/services/taskbarWidget/{constants,taskbarWidget}.ts）：
//   1. 只有「贴任务栏左端 / 右端」的空白才是停靠位，中间缺口不用；
//   2. 空白宽度门槛 = nano + 边距，够不到就**整窗隐藏**，绝不回退去压任务栏；
//   3. 停靠侧可偏好（left/right）并持久化，默认左、没有左就用右；
//   4. 候选边沿抖动先沿用旧值，250ms 后复查才采纳；
//   5. 已在停靠位附近（≤12 DIP）就不重新 setBounds，避免每轮轮询都把窗口拽一下。

/** 矩形。本层不做单位假设：调用方全程用物理像素，最后再转 DIP。 */
export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

export type Side = 'left' | 'right'
export type DockedStyle = 'normal' | 'nano'
export type WidgetState = 'docked' | 'free'
export type SnapStage = 'preview' | 'confirm'

export interface BlankCandidate {
  side: Side
  rect: Rect
}

/** 汽水 constants.ts 的同名常量，单位 DIP（用时乘 scaleFactor 转物理） */
export const WIDGET_WIDTH_DIP = {
  nano: 108,
  normal: { 1: 248, 2: 388 },
} as const

export const BLANK_POLL_INTERVAL_MS = 500
export const BLANK_CHANGE_VERIFY_DELAY_MS = 250
export const Z_ORDER_GUARD_INTERVAL_MS = 250
/** 极大值：只要附近有候选就进入 preview（汽水原值，语义是「拖动即预览」） */
export const SNAP_PREVIEW_DIP = 99999
export const SNAP_CONFIRM_DIP = 10
export const DOCKED_REPOSITION_EDGE_THRESHOLD_DIP = 12
export const DOCKED_EDGE_MARGIN_DIP = 12
export const WIDGET_MAX_HEIGHT_DIP = 40
/** 自由态窗口至少要有这么大一块落在某个屏幕工作区内，否则拉回来 */
export const MIN_VISIBLE_OVERLAP_DIP = 20
export const DOCKED_VISIBILITY_TRANSITION_DURATION_MS = 140
export const DOCKED_VISIBILITY_TRANSITION_FRAME_MS = 16
/** 拖拽把手宽度（DIP），与渲染层 .drag-handler-wrapper 保持一致 */
export const DRAG_REGION_WIDTH_DIP = 22
/** 原生 hover / 拖拽轮询间隔；16ms ≈ 60fps，保证拖动跟手 */
export const POINTER_POLL_INTERVAL_MS = 16

/** variant → 正常态宽度。汽水由服务端 AB 下发 variant，本项目固定用宽版 2 */
export function normalWidthDip(variant: number): number {
  return variant === 2 ? WIDGET_WIDTH_DIP.normal[2] : WIDGET_WIDTH_DIP.normal[1]
}

/** 空白格宽度门槛：nano + 边距（物理像素）。低于它的缺口连 nano 都放不下 */
export function blankMinWidthPhysical(scaleFactor: number): number {
  return Math.round((WIDGET_WIDTH_DIP.nano + DOCKED_EDGE_MARGIN_DIP) * scaleFactor)
}

/**
 * 给候选套上停靠边距：两侧都从任务栏边缘让出 12 DIP，只是实现方向不同。
 *
 * 左侧靠「移动 x」让左边距，右侧靠「收窄宽度」让右边距（x 是左缘，收窄即右缘内缩）。
 * 别把这当成 bug 去"修"成贴死右缘——汽水停靠在右端时同样留 12DIP 空隙，
 * 贴死会让小窗边框与任务栏边缘粘连，视觉上像是任务栏被划了一道。
 */
export function applyDockedMargin(
  candidate: BlankCandidate,
  scaleFactor: number,
): BlankCandidate {
  const margin = Math.min(
    Math.round(DOCKED_EDGE_MARGIN_DIP * scaleFactor),
    candidate.rect.width,
  )
  return {
    ...candidate,
    rect: {
      ...candidate.rect,
      x: candidate.side === 'left' ? candidate.rect.x + margin : candidate.rect.x,
      width: candidate.rect.width - margin,
    },
  }
}

/** 够宽 → normal；只够 nano → nano；连 nano 都不够 → null（该候选作废） */
export function resolveDockedStyle(
  candidate: BlankCandidate,
  normalWidth: number,
  scaleFactor: number,
): DockedStyle | null {
  if (candidate.rect.width >= Math.round(normalWidth * scaleFactor)) return 'normal'
  if (candidate.rect.width >= Math.round(WIDGET_WIDTH_DIP.nano * scaleFactor)) return 'nano'
  return null
}

/** 停靠矩形：宽取「档位宽与空白宽的较小者」，高不超过 40 DIP，垂直居中，右侧贴右缘 */export function getDockedRect(
  candidate: BlankCandidate,
  style: DockedStyle,
  normalWidth: number,
  scaleFactor: number,
): Rect {
  const maxHeight = Math.round(WIDGET_MAX_HEIGHT_DIP * scaleFactor)
  const wanted = style === 'nano' ? WIDGET_WIDTH_DIP.nano : normalWidth
  const width = Math.min(Math.round(wanted * scaleFactor), candidate.rect.width)
  const height = Math.min(candidate.rect.height, maxHeight)
  const x =
    candidate.side === 'right'
      ? candidate.rect.x + candidate.rect.width - width
      : candidate.rect.x
  return {
    x,
    y: candidate.rect.y + Math.round((candidate.rect.height - height) / 2),
    width,
    height: Math.max(1, height),
  }
}

/** 两矩形的「边缘间距」：相交为 0，否则取 x/y 间隙的欧氏距离 */
export function edgeDistance(a: Rect, b: Rect): number {
  const gapX = Math.max(a.x, b.x) - Math.min(a.x + a.width, b.x + b.width)
  const gapY = Math.max(a.y, b.y) - Math.min(a.y + a.height, b.y + b.height)
  const dx = Math.max(0, gapX)
  const dy = Math.max(0, gapY)
  return Math.sqrt(dx * dx + dy * dy)
}

export function rectsIntersect(a: Rect, b: Rect): boolean {
  const overlapX = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x))
  const overlapY = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y))
  return overlapX > 0 && overlapY > 0
}

/** 横向任务栏才支持停靠（竖向塞不下横条） */
export function isTaskbarPositionSupported(taskbarRect: Rect): boolean {
  return taskbarRect.width >= taskbarRect.height
}

/** 吸附档位：够近 → confirm（松手即固定），否则 preview（只显示虚线框） */
export function getSnapStage(distancePhysical: number, scaleFactor: number): SnapStage | null {
  if (distancePhysical < SNAP_CONFIRM_DIP * scaleFactor) return 'confirm'
  if (distancePhysical < SNAP_PREVIEW_DIP * scaleFactor) return 'preview'
  return null
}

function dockedEdge(rect: Pick<Rect, 'x' | 'width'>, side: Side): number {
  return side === 'right' ? rect.x + rect.width : rect.x
}

/** 到任务栏同侧边缘的水平距离（拖到任务栏上时用它选候选，避免在中部乱跳） */
export function distanceToTaskbarSide(
  rect: Pick<Rect, 'x' | 'width'>,
  taskbarRect: Pick<Rect, 'x' | 'width'>,
  side: Side,
): number {
  return Math.abs(dockedEdge(rect, side) - dockedEdge(taskbarRect, side))
}

/**
 * 是否需要重新摆放停靠窗。
 * y / 宽 / 高任一变化就必须动；水平方向只在「同侧边缘差 > 12 DIP」时才动——
 * 任务栏图标轻微重排会让候选边缘抖动几像素，每轮都 setBounds 会造成可见抖动。
 */
export function shouldRepositionDocked(
  current: Rect,
  target: Rect,
  side: Side,
  scaleFactor: number,
): boolean {
  if (current.y !== target.y || current.width !== target.width || current.height !== target.height) {
    return true
  }
  const threshold = Math.round(DOCKED_REPOSITION_EDGE_THRESHOLD_DIP * scaleFactor)
  return Math.abs(dockedEdge(current, side) - dockedEdge(target, side)) > threshold
}

/** 默认停靠侧：有左用左，没左用右，一个都没有则未定 */
export function defaultPreferredSide(candidates: readonly BlankCandidate[]): Side | undefined {
  return (
    candidates.find((c) => c.side === 'left')?.side ??
    candidates.find((c) => c.side === 'right')?.side
  )
}

/** 按偏好取候选；偏好侧当前没有空白时退到第一个候选（而不是直接隐藏） */
export function preferredCandidate(
  candidates: readonly BlankCandidate[],
  preferredSide: Side | undefined,
): BlankCandidate | undefined {
  return candidates.find((c) => c.side === preferredSide) ?? candidates[0]
}

/** 候选的「稳定边」：左侧看左缘、右侧看右缘 */
export function candidateEdge(candidate: BlankCandidate): number {
  return dockedEdge(candidate.rect, candidate.side)
}

export interface StabilizeResult {
  candidates: BlankCandidate[]
  /** 本轮检测到边沿变化，需要 250ms 后复查一次才采纳 */
  changed: boolean
  /** 更新后的稳定边表（调用方持有） */
  stableEdges: Map<Side, number>
}

/**
 * 候选稳定化：抑制任务栏刷新造成的一次性抖动。
 *
 * - 非停靠维护态（自由 / 拖拽中）：直接采纳，并清空历史（下次停靠重新建立基线）；
 * - verified=true（250ms 复查那一轮）：无条件采纳并刷新基线；
 * - 否则发现任一侧边沿变了：**返回上一轮缓存**并请求复查。
 *
 * 注意返回的 stableEdges 是新 Map，调用方须整体替换，别原地改。
 */
export function stabilizeCandidates(
  incoming: readonly BlankCandidate[],
  cached: readonly BlankCandidate[],
  stableEdges: ReadonlyMap<Side, number>,
  maintainDocked: boolean,
  verified: boolean,
): StabilizeResult {
  if (!maintainDocked) {
    return { candidates: [...incoming], changed: false, stableEdges: new Map() }
  }

  const next = new Map<Side, number>()
  let changed = false
  for (const candidate of incoming) {
    const edge = candidateEdge(candidate)
    const stable = stableEdges.get(candidate.side)
    if (stable === undefined || verified) {
      next.set(candidate.side, edge)
      continue
    }
    if (edge !== stable) {
      changed = true
      // 沿用旧基线：这一轮不采纳，等复查确认「真的变了」而不是刷新抖动
      next.set(candidate.side, stable)
    } else {
      next.set(candidate.side, edge)
    }
  }

  if (changed) {
    return { candidates: [...cached], changed: true, stableEdges: next }
  }
  return { candidates: [...incoming], changed: false, stableEdges: next }
}

export interface SnapTarget {
  candidate: BlankCandidate
  style: DockedStyle
  stage: SnapStage
  distance: number
}

/**
 * 拖拽中的吸附目标判定（汽水 resolveSnapTarget 的等价实现）。
 *
 * 与任务栏**相交**时直接 confirm，并按「到任务栏同侧边缘的距离」选候选；
 * 未相交时按「到候选停靠矩形的边缘距离」选最近的，再由距离定 preview/confirm。
 *
 * 两段式（先选最近、再定 stage）是照汽水的：`findNearestCandidateBy` 里已经跳过
 * 放不下 nano 的候选，返回的是「能落地且最近」的那一个；stage 也只对它算一次。
 * 若把 stage 塞进选最近的循环里，最近候选 stage 不通过时会去捞一个更远的候选，
 * 松手就吸附到用户没瞄准的另一侧——这类错位用户只会觉得「它自己乱跑」。
 */
export function resolveSnapTarget(
  windowRect: Rect,
  taskbarRect: Rect | null,
  candidates: readonly BlankCandidate[],
  normalWidth: number,
  scaleFactor: number,
): SnapTarget | null {
  const intersecting = taskbarRect ? rectsIntersect(windowRect, taskbarRect) : false

  let candidate: BlankCandidate | undefined
  let style: DockedStyle | undefined
  let distance = Infinity
  for (const c of candidates) {
    const resolved = resolveDockedStyle(c, normalWidth, scaleFactor)
    if (!resolved) continue
    const d =
      intersecting && taskbarRect
        ? distanceToTaskbarSide(windowRect, taskbarRect, c.side)
        : edgeDistance(windowRect, getDockedRect(c, resolved, normalWidth, scaleFactor))
    if (d >= distance) continue
    candidate = c
    style = resolved
    distance = d
  }
  if (!candidate || !style) return null

  const stage = intersecting ? 'confirm' : getSnapStage(distance, scaleFactor)
  if (!stage) return null
  return { candidate, style, stage, distance }
}

/** 自由态兜底位：主屏工作区 80% / 80%（竖向任务栏、无任务栏时用） */
export function unsupportedFallbackPosition(
  workArea: Rect,
  width: number,
  height: number,
): { x: number; y: number } {
  return clampToWorkArea(
    {
      x: Math.round(workArea.x + workArea.width * 0.8),
      y: Math.round(workArea.y + workArea.height * 0.8),
      width,
      height,
    },
    workArea,
  )
}

/** 把矩形夹进工作区（宽高也夹，避免比屏幕还大时算出负坐标） */
export function clampToWorkArea(bounds: Rect, workArea: Rect): Rect {
  const width = Math.min(bounds.width, workArea.width)
  const height = Math.min(bounds.height, workArea.height)
  return {
    x: Math.max(workArea.x, Math.min(bounds.x, workArea.x + workArea.width - width)),
    y: Math.max(workArea.y, Math.min(bounds.y, workArea.y + workArea.height - height)),
    width,
    height,
  }
}

/** 自由态是否还「看得见」：与任一屏幕工作区的重叠都要超过 20 DIP */
export function isVisibleOnAnyDisplay(bounds: Rect, workAreas: readonly Rect[]): boolean {
  return workAreas.some((wa) => {
    const overlapX = Math.max(
      0,
      Math.min(bounds.x + bounds.width, wa.x + wa.width) - Math.max(bounds.x, wa.x),
    )
    const overlapY = Math.max(
      0,
      Math.min(bounds.y + bounds.height, wa.y + wa.height) - Math.max(bounds.y, wa.y),
    )
    return overlapX > MIN_VISIBLE_OVERLAP_DIP && overlapY > MIN_VISIBLE_OVERLAP_DIP
  })
}

/** 光标是否落在窗口内（物理像素） */
export function pointInRect(point: { x: number; y: number }, rect: Rect): boolean {
  return (
    point.x >= rect.x &&
    point.x < rect.x + rect.width &&
    point.y >= rect.y &&
    point.y < rect.y + rect.height
  )
}

/**
 * 光标是否落在左侧拖拽把手上。
 * 把手宽度按 DIP 定义再乘缩放，与渲染层 .drag-handler-wrapper 的 22px 对齐；
 * 窗口比把手还窄时整窗都可拖（nano 极端窄场景）。
 */
export function pointInDragRegion(
  point: { x: number; y: number },
  rect: Rect,
  scaleFactor: number,
): boolean {
  if (!pointInRect(point, rect)) return false
  const width = Math.min(Math.round(DRAG_REGION_WIDTH_DIP * scaleFactor), rect.width)
  return point.x < rect.x + width
}

/** 停靠淡入淡出的缓动（汽水 easeInOutCubic 原式） */
export function easeInOutCubic(progress: number): number {
  return progress < 0.5
    ? 4 * progress * progress * progress
    : 1 - Math.pow(-2 * progress + 2, 3) / 2
}