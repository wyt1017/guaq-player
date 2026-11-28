// 任务栏快捷播控（按汽水音乐 3.7.0 的规格重做）
//
// 逆向依据（D:\game\Soda Music\3.7.0\resources）：
//   app.asar → main.js.map 的 sourcesContent 还原出
//     src/services/taskbarWidget/taskbarWidget.ts（服务本体：停靠/拖拽/稳定化/淡入淡出）
//     src/services/taskbarWidget/constants.ts（全部阈值常量）
//     src/services/window/builders/taskbarWidget{,Shadow}.ts（窗口构造参数）
//   taskbarWidget.asar / taskbarWidgetShadow.asar → Widget.vue / Shadow.vue（UI 与滚动）
//   app.asar.unpacked/taskbar_widget_helper.node → 原生 helper（导出名与类名已核对）
//
// 停靠能力由本项目自研插件 packages/electron-taskbar-widget（koffi 调公开 Win32 API）
// 提供，不依赖汽水的私有 .node。判定规则全在 miniGeometry.ts（纯函数，可离线断言）。
//
// 与汽水的行为对齐清单：
//   · 空白格门槛 = (nano + 边距) × 缩放；只认贴任务栏左/右端的缺口
//   · 一个候选都没有 → **隐藏窗口**，绝不回退去压任务栏图标
//   · 停靠侧可偏好并持久化（默认左、无左用右）
//   · 候选边沿抖动先沿用旧值，250ms 复查才采纳；重定位阈值 12 DIP
//   · 500ms 轮询空白格（in-flight 去重 + 排队补一轮）、250ms z-order 守护（仅停靠态）
//   · 拖拽/悬停由主进程轮询原生光标驱动（NOACTIVATE 窗口拿不到可靠指针事件）
//   · 吸附：与任务栏相交即 confirm；否则按边缘距离 <10 DIP 判 confirm
//   · 关闭按钮 = 停用整个功能（不是 hide），并即时同步托盘勾选态
//   · 屏蔽拖拽区右键系统菜单（汽水用 WM_INITMENU hook）
import { app, BrowserWindow, ipcMain, screen, type Display, type Rectangle } from 'electron'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import * as taskbarWidget from '../packages/electron-taskbar-widget'
import { dlog } from './log'
import {
  BLANK_CHANGE_VERIFY_DELAY_MS,
  BLANK_POLL_INTERVAL_MS,
  DOCKED_VISIBILITY_TRANSITION_DURATION_MS,
  DOCKED_VISIBILITY_TRANSITION_FRAME_MS,
  POINTER_POLL_INTERVAL_MS,
  WIDGET_MAX_HEIGHT_DIP,
  Z_ORDER_GUARD_INTERVAL_MS,
  applyDockedMargin,
  blankMinWidthPhysical,
  clampToWorkArea,
  defaultPreferredSide,
  easeInOutCubic,
  getDockedRect,
  isTaskbarPositionSupported,
  isVisibleOnAnyDisplay,
  normalWidthDip,
  pointInDragRegion,
  pointInRect,
  preferredCandidate,
  resolveDockedStyle,
  resolveSnapTarget,
  rectsIntersect,
  shouldRepositionDocked,
  stabilizeCandidates,
  unsupportedFallbackPosition,
  type BlankCandidate,
  type DockedStyle,
  type Rect,
  type Side,
  type SnapStage,
  type WidgetState,
} from './miniGeometry'
import { miniHtml, previewHtml } from './miniWidgetHtml'
import { PRELOAD, createWindow, getMainWindow } from './window'

/**
 * 正常态宽度档位。汽水由服务端 AB 下发 variant（1=248 / 2=388），
 * 本项目没有 AB 通道，固定用宽版 2（信息区与播控按钮同时常驻）。
 */
const WIDGET_VARIANT = 2

/** 小窗展示数据（主窗渲染层 → 小窗） */
interface MiniMeta {
  title: string
  artist: string
  cover: string
  playing: boolean
  liked: boolean
}

/** 歌词行（秒）。行级 LRC，无逐字数据 */
interface MiniLyrics {
  lines: Array<{ time: number; text: string }>
}

/** 播放时钟锚点：小窗据此自行插值，避免主窗高频推送歌词文本 */
interface MiniClock {
  position: number
  playing: boolean
  loading: boolean
  offset: number
}

/**
 * 持久化偏好。字段严格对齐汽水：它只存 autoStart 与 preferredSide 两项
 * （`type TaskbarWidgetPersistedState = Pick<TaskbarWidgetState, 'autoStart' | 'preferredSide'>`）。
 *
 * 刻意**不存**自由态位置：汽水重启后 widgetState 一律从 docked 开始，
 * 上次拖到哪不记。多存一份位置看着贴心，但会和「停靠优先」的语义打架——
 * 用户把窗口拖到屏幕中间，下次启动仍应尝试回到任务栏。
 */
interface MiniPref {
  /** 对应汽水 autoStart：关闭按钮会置 false，托盘可再开 */
  enabled: boolean
  preferredSide?: Side
}

let miniWindow: BrowserWindow | null = null
let previewWindow: BrowserWindow | null = null
let previewReady = false
let previewVisible = false

let widgetState: WidgetState = 'docked'
let dockedStyle: DockedStyle = 'nano'
let theme: 'dark' | 'light' = 'dark'
let snapStage: SnapStage | null = null
let hovering = false
let inDragRegion = false

let lastMeta: MiniMeta | null = null
let lastLyrics: MiniLyrics | null = null
let lastClock: MiniClock | null = null

let prefLoaded = false
let pref: MiniPref = { enabled: true }

// 任务栏与候选缓存（**物理像素**，与原生 helper 同口径）
let taskbarHwnd: number | null = null
let taskbarPhysical: Rect | null = null
let candidates: BlankCandidate[] = []
let stableEdges = new Map<Side, number>()
let taskbarSupportsDocking = true

// 轮询与守护
let blankTimer: ReturnType<typeof setInterval> | null = null
let blankInFlight = false
let blankQueued = false
let blankVerifyTimer: ReturnType<typeof setTimeout> | null = null
let blankVerified = false
let zOrderTimer: ReturnType<typeof setInterval> | null = null
let pointerTimer: ReturnType<typeof setInterval> | null = null
let themeUnsub: (() => void) | null = null
let displayHooked = false

// 拖拽（主进程驱动）
let dragging: { offX: number; offY: number } | null = null

// 停靠呈现（淡入淡出）状态机：字段原地更新，对象本身不换（见 resetPresentation）
const presentation = { hasPresented: false, visible: false, side: null as Side | null, version: 0 }

/** 托盘勾选态同步回调，由 main.ts 注入（避免 tray ↔ miniTaskbar 循环依赖） */
let onVisibilityChanged: (() => void) | null = null
export function setMiniVisibilityListener(cb: (() => void) | null): void {
  onVisibilityChanged = cb
}

/** 惰性求值：userData 在 main.ts 里 setPath 之后才正确 */
function prefPath(): string {
  return join(app.getPath('userData'), 'mini-taskbar.json')
}

function loadPref(): MiniPref {
  if (prefLoaded) return pref
  prefLoaded = true
  try {
    const raw = JSON.parse(readFileSync(prefPath(), 'utf8')) as Partial<MiniPref>
    pref = {
      // 兼容旧存档：老实现写过 enabled/docked/x/y，这里只认前两项开关与偏好侧，
      // 其余字段读到即忽略（文件仍可复用，不必迁移）。
      enabled: raw?.enabled !== false,
      preferredSide:
        raw?.preferredSide === 'right'
          ? 'right'
          : raw?.preferredSide === 'left'
            ? 'left'
            : undefined,
    }
  } catch {
    /* 没存过 / 文件损坏：保持默认开启 */
  }
  return pref
}

function savePref(next: MiniPref): void {
  pref = next
  try {
    writeFileSync(prefPath(), JSON.stringify(next), 'utf8')
  } catch {
    /* 写不进偏好只影响下次启动 */
  }
}

function normalWidth(): number {
  return normalWidthDip(WIDGET_VARIANT)
}

/** 物理点 → 该点所在显示器的缩放（汽水 getScaleFactorForPhysicalPoint 等价） */
function scaleAtPhysical(point: { x: number; y: number }): number {
  const dip = screen.screenToDipPoint({ x: Math.round(point.x), y: Math.round(point.y) })
  return screen.getDisplayNearestPoint(dip).scaleFactor
}

function scaleOfRect(rect: Rect): number {
  return scaleAtPhysical(rect)
}

function currentScale(): number {
  if (taskbarPhysical) return scaleOfRect(taskbarPhysical)
  return screen.getPrimaryDisplay().scaleFactor
}

/** 物理矩形 → Electron DIP 矩形 */
function toDip(rect: Rect): Rectangle {
  const dip = screen.screenToDipRect(null, {
    x: Math.round(rect.x),
    y: Math.round(rect.y),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  })
  return dip
}

/** Electron DIP 矩形 → 物理矩形（用于与原生候选同口径比较） */
function toPhysical(rect: Rectangle): Rect {
  const p = screen.dipToScreenRect(null, rect)
  return { x: p.x, y: p.y, width: p.width, height: p.height }
}

function workAreasDip(): Rect[] {
  return screen.getAllDisplays().map((d: Display) => ({ ...d.workArea }))
}

function send(channel: string, payload: unknown): void {
  if (!miniWindow || miniWindow.isDestroyed()) return
  miniWindow.webContents.send(channel, payload)
}

function pushAll(): void {
  send('mini:variant', WIDGET_VARIANT)
  send('mini:mode', widgetState)
  send('mini:theme', theme)
  send('mini:hover', { hover: hovering, inDragRegion })
  if (lastMeta) send('mini:update', lastMeta)
  if (lastLyrics) send('mini:lyrics', lastLyrics)
  if (lastClock) send('mini:clock', lastClock)
}

function setTheme(next: 'dark' | 'light'): void {
  if (theme === next) return
  theme = next
  // 不透明窗口底色跟随任务栏深浅色，避免深色任务栏上出现一块浅底
  const bg = next === 'light' ? '#f3f3f3' : '#1c1e24'
  if (miniWindow && !miniWindow.isDestroyed()) miniWindow.setBackgroundColor(bg)
  if (previewWindow && !previewWindow.isDestroyed()) previewWindow.setBackgroundColor(bg)
  send('mini:theme', next)
  if (previewWindow && !previewWindow.isDestroyed() && previewReady) {
    void previewWindow.webContents.executeJavaScript(
      'window.__setTheme && window.__setTheme(' + JSON.stringify(next) + ')',
    )
  }
}

function setHover(next: boolean, nextInDrag: boolean): void {
  if (hovering === next && inDragRegion === nextInDrag) return
  hovering = next
  inDragRegion = nextInDrag
  send('mini:hover', { hover: next, inDragRegion: nextInDrag })
}

function setWidgetState(next: WidgetState): void {
  if (widgetState === next) return
  widgetState = next
  send('mini:mode', next)
}

function openMainWindow(): void {
  const w = getMainWindow()
  if (!w || w.isDestroyed()) {
    createWindow()
    return
  }
  if (w.isMinimized()) w.restore()
  w.show()
  w.focus()
}

function notifyVisibility(): void {
  onVisibilityChanged?.()
}

/**
 * 把启用态反向推给主窗渲染层：托盘菜单、小窗 ✕ 与设置页开关必须同一份状态。
 * 窗口尚未创建时静默跳过，设置页打开时会自行 invoke 一次。
 */
function notifyMainEnabled(): void {
  const w = getMainWindow()
  if (!w || w.isDestroyed() || !w.webContents) return
  w.webContents.send('mini:enabled', isMiniEnabled())
}

/**
 * 停靠态窗口的真实可见性。
 *
 * 淡入淡出期间窗口可能已 show 但 opacity=0（或反过来），
 * 用 isVisible() 判会给出「肉眼看不见但托盘打勾」的中间态。
 * presentation.visible 才是呈现状态机的结论，与用户看到的一致。
 */
function dockedVisible(): boolean {
  return !!miniWindow && !miniWindow.isDestroyed() && presentation.visible
}

// ── 停靠维护条件 ────────────────────────────────────────────────────
function shouldMaintainDocked(): boolean {
  return widgetState === 'docked' && !dragging
}

// ── 呈现（淡入淡出 + 定位） ─────────────────────────────────────────
function resetPresentation(resetHistory = false): void {
  presentation.version += 1
  presentation.visible = false
  presentation.side = null
  if (resetHistory) presentation.hasPresented = false
  if (miniWindow && !miniWindow.isDestroyed()) miniWindow.setOpacity(1)
}

function transitionActive(id: number): boolean {
  return id === presentation.version
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function animateOpacity(
  win: BrowserWindow,
  from: number,
  to: number,
  id: number,
): Promise<boolean> {
  if (win.isDestroyed()) return false
  win.setOpacity(from)
  const start = Date.now()
  for (;;) {
    if (win.isDestroyed() || !transitionActive(id)) return false
    const progress = Math.min(1, (Date.now() - start) / DOCKED_VISIBILITY_TRANSITION_DURATION_MS)
    win.setOpacity(from + (to - from) * easeInOutCubic(progress))
    if (progress >= 1) {
      // 收尾强制落到目标值：帧步进受定时器抖动影响，最后一帧可能停在 0.98。
      // 停靠态窗口本身是透明的（alpha 就是它的全部可见性），差 2% 看不出来，
      // 但一旦中途被 transitionVersion 作废，opacity 会永久停在半透明。
      win.setOpacity(to)
      return true
    }
    await delay(DOCKED_VISIBILITY_TRANSITION_FRAME_MS)
  }
}

interface PresentationTarget {
  candidate: BlankCandidate
  style: DockedStyle
}

/**
 * 应用停靠呈现目标；target=null 表示「没有可用空白」→ 隐藏窗口。
 *
 * 淡入淡出只在「已经呈现过」且（此前不可见 / 换了停靠侧 / 要隐藏）时才做，
 * 首次出现与同侧微调直接落位，避免每次轮询都闪一下。
 */
async function applyPresentation(
  target: PresentationTarget | null,
  animated = true,
): Promise<void> {
  const win = miniWindow
  if (!win || win.isDestroyed()) return

  const id = ++presentation.version
  // 与汽水一致：用「呈现状态机里的 visible」判上一次是否真的呈现过，
  // 不用 win.isVisible()/opacity：淡出过程中窗口仍 isVisible 但 opacity 已到 0，
  // 拿它当依据会把「换侧」的第二次进入误判成"首次出现"从而漏掉淡出。
  const wasVisible = win.isVisible() && presentation.visible
  const shouldAnimate =
    animated &&
    presentation.hasPresented &&
    (target ? !wasVisible || presentation.side !== target.candidate.side : wasVisible)
  const fadeOutFirst = shouldAnimate && (!target || wasVisible)

  if (fadeOutFirst) {
    const ok = await animateOpacity(win, 1, 0, id)
    if (!ok) return
  }
  if (win.isDestroyed() || !transitionActive(id)) return

  if (!target) {
    win.hide()
    presentation.visible = false
    presentation.side = null
    notifyVisibility()
    return
  }

  win.setOpacity(shouldAnimate ? 0 : 1)
  positionToDocked(win, target.candidate, target.style, {
    respectEdgeThreshold: !(shouldAnimate || !wasVisible),
  })
  ensureAbove(win, true)

  if (shouldAnimate) {
    const ok = await animateOpacity(win, 0, 1, id)
    if (!ok) return
  }
  if (win.isDestroyed() || !transitionActive(id)) return

  presentation.hasPresented = true
  presentation.visible = true
  presentation.side = target.candidate.side
  notifyVisibility()
}

function positionToDocked(
  win: BrowserWindow,
  candidate: BlankCandidate,
  style: DockedStyle,
  options: { respectEdgeThreshold?: boolean } = {},
): void {
  if (win.isDestroyed()) return
  const sf = scaleOfRect(candidate.rect)
  const physical = getDockedRect(candidate, style, normalWidth(), sf)
  const dip = toDip(physical)
  if (
    !options.respectEdgeThreshold ||
    shouldRepositionDocked(toPhysical(win.getBounds()), physical, candidate.side, sf)
  ) {
    win.setBounds(dip)
  }
  if (!win.isVisible()) win.showInactive()
}

function positionToFree(win: BrowserWindow, position?: { x: number; y: number }): void {
  if (win.isDestroyed()) return
  resetPresentation()
  const bounds = win.getBounds()
  const next = {
    ...bounds,
    ...position,
    width: normalWidth(),
    height: WIDGET_MAX_HEIGHT_DIP,
  }
  win.setBounds(next)
  if (!win.isVisible()) win.showInactive()
  notifyVisibility()
}

// ── z-order 守护 ────────────────────────────────────────────────────
function ensureAbove(win: BrowserWindow | null = miniWindow, force = false): void {
  if (!win || win.isDestroyed() || !win.isVisible()) return
  if (!force && !shouldMaintainDocked()) return
  try {
    const handle = win.getNativeWindowHandle()
    const taskbar = taskbarHwnd ?? taskbarWidget.findTaskbar()
    if (taskbar) {
      taskbarHwnd = taskbar
      if (taskbarWidget.ensureAboveTaskbar(handle, taskbar)) return
    }
    taskbarWidget.ensureTopmost(handle)
  } catch {
    win.setAlwaysOnTop(true, 'screen-saver')
    win.moveTop()
  }
}

function syncZOrderGuard(): void {
  if (!shouldMaintainDocked()) {
    if (zOrderTimer) {
      clearInterval(zOrderTimer)
      zOrderTimer = null
    }
    return
  }
  if (zOrderTimer) return
  zOrderTimer = setInterval(() => ensureAbove(), Z_ORDER_GUARD_INTERVAL_MS)
  ensureAbove()
}

// ── 空白格轮询 ──────────────────────────────────────────────────────
function requestBlankPoll(): void {
  if (blankInFlight) {
    blankQueued = true
    return
  }
  void runBlankPoll().catch((error) => {
    dlog(`[mini] 空白格轮询失败：${String(error)}`)
  })
}

async function runBlankPoll(): Promise<void> {
  blankInFlight = true
  try {
    await pollBlanks()
  } finally {
    blankInFlight = false
  }
  // 补跑必须放在 finally 之外：finally 里带 return 会吞掉异常信息，
  // 也会让「本轮已排队」这件事在 throw 时被静默丢弃。
  if (blankQueued && blankTimer) {
    blankQueued = false
    requestBlankPoll()
  } else {
    blankQueued = false
  }
}

function scheduleBlankVerification(): void {
  if (blankVerifyTimer) return
  blankVerifyTimer = setTimeout(() => {
    blankVerifyTimer = null
    blankVerified = true
    restartBlankTimer()
    requestBlankPoll()
  }, BLANK_CHANGE_VERIFY_DELAY_MS)
}

function restartBlankTimer(): void {
  if (!blankTimer) return
  clearInterval(blankTimer)
  blankTimer = setInterval(() => requestBlankPoll(), BLANK_POLL_INTERVAL_MS)
}

function cancelBlankVerification(): void {
  if (blankVerifyTimer) {
    clearTimeout(blankVerifyTimer)
    blankVerifyTimer = null
  }
  blankVerified = false
}

/** 取用「复查那一轮」标记：读完即复位，只影响当轮一次判定 */
function consumeBlankVerified(): boolean {
  const verified = blankVerified
  blankVerified = false
  return verified
}

function startBlankPolling(): void {
  if (blankTimer) return
  blankTimer = setInterval(() => requestBlankPoll(), BLANK_POLL_INTERVAL_MS)
  requestBlankPoll()
}

function stopBlankPolling(): void {
  if (blankTimer) {
    clearInterval(blankTimer)
    blankTimer = null
  }
  blankQueued = false
  cancelBlankVerification()
}

/** 任务栏能力不可用时的自由态兜底位（主屏工作区 80%/80%） */
function toFreeFallback(): { x: number; y: number } {
  const workArea = screen.getPrimaryDisplay().workArea
  const pos = unsupportedFallbackPosition(workArea, normalWidth(), WIDGET_MAX_HEIGHT_DIP)
  return { x: pos.x, y: pos.y }
}

/** 从停靠态退到自由态；已在自由态 / 正在拖拽时什么都不做 */
function fallbackToFree(position?: { x: number; y: number }): void {
  const win = miniWindow
  if (!win || win.isDestroyed() || dragging) return
  taskbarSupportsDocking = false
  candidates = []
  stableEdges = new Map()
  cancelBlankVerification()
  clearPreview()
  if (widgetState !== 'docked') return
  setWidgetState('free')
  positionToFree(win, position ?? toFreeFallback())
  syncZOrderGuard()
}

/** 枚举空白格 → 稳定化 → 决定停靠呈现（汽水 pollBlanks 的等价流程） */
async function pollBlanks(): Promise<void> {
  const win = miniWindow
  if (!win || win.isDestroyed()) return

  let result: NonNullable<ReturnType<typeof taskbarWidget.findBlanksPhysical>>
  try {
    const info = taskbarWidget.getTaskbarRectPhysical()
    if (info) taskbarPhysical = info
    const sf = currentScale()
    const exclude: Buffer[] = [win.getNativeWindowHandle()]
    if (previewWindow && !previewWindow.isDestroyed()) {
      exclude.push(previewWindow.getNativeWindowHandle())
    }
    const blanks = taskbarWidget.findBlanksPhysical({
      minWidth: blankMinWidthPhysical(sf),
      excludeHwnds: exclude,
    })
    if (!blanks) {
      // 拿不到任务栏（插件加载失败 / 非 Windows 下跑起来）：落到自由态，
      // 否则窗口永远停在构造时的 1×1 且不显示，用户会以为功能坏了。
      // 汽水没有这一支（它的 native helper 一定在），这是本项目必要的兜底。
      fallbackToFree(toFreeFallback())
      return
    }
    result = blanks
  } catch (error) {
    dlog(`[mini] 任务栏空白格获取失败：${String(error)}`)
    fallbackToFree(toFreeFallback())
    return
  }

  taskbarHwnd = result.taskbar.handle
  taskbarPhysical = result.taskbar.rect

  // 竖向任务栏：退出停靠，落到主屏 80%/80% 的自由位
  if (!isTaskbarPositionSupported(result.taskbar.rect)) {
    // 竖向任务栏的兜底位是 DIP（workArea 本身就是 DIP），**不要再除缩放**
    fallbackToFree(toFreeFallback())
    return
  }
  taskbarSupportsDocking = true

  const sf = scaleOfRect(result.taskbar.rect)
  const incoming = result.candidates.map((c) => applyDockedMargin(c, sf))
  // verified 只在「正在维护停靠」时才有意义（汽水把这两件事都放在 stabilize 内部，
  // 非维护态直接清空基线返回原值）。放在这里是为了不让自由态/拖拽态误消费掉它。
  const maintain = shouldMaintainDocked()
  const verified = maintain ? consumeBlankVerified() : false
  const stabilized = stabilizeCandidates(incoming, candidates, stableEdges, maintain, verified)
  candidates = stabilized.candidates
  stableEdges = stabilized.stableEdges
  // 边沿抖动：stabilize 已自行排好 250ms 复查；**本轮仍继续走流程**，
  // 只是后续定位用的是稳定化后的旧候选（与汽水一致，别在这里 return 掉整个轮次）。
  if (stabilized.changed) scheduleBlankVerification()

  if (!maintain) return

  // 判空必须用**本轮新枚举值**：任务栏图标刚占满时，旧缓存可能还留着候选，
  // 用缓存判空会让窗口多停 250ms 才隐藏（汽水此处就是 candidates，不是 cached）。
  if (incoming.length === 0) {
    await applyPresentation(null)
    return
  }
  const preferred = ensurePreferredSide()
  const candidate = preferredCandidate(candidates, preferred)
  const style = candidate ? resolveDockedStyle(candidate, normalWidth(), sf) : null
  if (!candidate || !style) {
    await applyPresentation(null)
    return
  }
  dockedStyle = style
  await applyPresentation({ candidate, style })
}

function ensurePreferredSide(): Side | undefined {
  const p = loadPref()
  if (p.preferredSide) return p.preferredSide
  const side = defaultPreferredSide(candidates)
  if (side) savePref({ ...p, preferredSide: side })
  return side
}

// ── 阴影预览窗 ──────────────────────────────────────────────────────
function ensurePreviewWindow(): void {
  if (previewWindow && !previewWindow.isDestroyed()) return
  previewReady = false
  previewWindow = new BrowserWindow({
    width: 1,
    height: 1,
    frame: false,
    // 本机透明窗口合成不可靠（会画成一条略深于任务栏的暗条），改用不透明底色
    transparent: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    focusable: false,
    hasShadow: false,
    roundedCorners: false,
    show: false,
    backgroundColor: '#1c1e24',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      zoomFactor: 1,
      // 被任务栏遮挡时也不要停帧，否则会出现「窗口在、内容不刷新」
      backgroundThrottling: false,
    },
  })
  previewWindow.setAlwaysOnTop(true, 'screen-saver')
  previewWindow.setIgnoreMouseEvents(true)
  // 屏蔽拖拽区右键系统菜单（汽水 WM_INITMENU hook）
  hookSystemMenu(previewWindow)
  previewWindow.webContents.on('did-finish-load', () => {
    previewReady = true
    void previewWindow?.webContents.executeJavaScript(
      'window.__setTheme && window.__setTheme(' + JSON.stringify(theme) + ')',
    )
    paintPreview()
  })
  void previewWindow.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(previewHtml()))
  previewWindow.on('closed', () => {
    previewWindow = null
    previewReady = false
  })
  try {
    taskbarWidget.attachWindow(previewWindow.getNativeWindowHandle(), {
      owner: taskbarHwnd ?? undefined,
    })
  } catch (error) {
    dlog(`[mini] 预览窗挂载失败：${String(error)}`)
  }
}

/** 汽水用 hookWindowMessage(WM_INITMENU) 把拖拽区右键菜单按掉 */
function hookSystemMenu(win: BrowserWindow): void {
  if (process.platform !== 'win32') return
  const WM_INITMENU = 0x0116
  try {
    win.hookWindowMessage(WM_INITMENU, () => {
      win.setEnabled(false)
      win.setEnabled(true)
    })
  } catch {
    /* 极端环境下 hook 不可用：退化为默认行为，不影响播控 */
  }
}

function parkPreviewOffscreen(): void {
  if (!previewWindow || previewWindow.isDestroyed()) return
  previewWindow.setBounds({
    x: -32000,
    y: -32000,
    width: normalWidth(),
    height: WIDGET_MAX_HEIGHT_DIP,
  })
}

function paintPreview(): void {
  if (!previewWindow || previewWindow.isDestroyed() || !previewReady) return
  const confirm = snapStage === 'confirm'
  const text = confirm ? '松手固定播控' : '将播控移动到此处'
  void previewWindow.webContents.executeJavaScript(
    'window.__setPreview && window.__setPreview(' + JSON.stringify(text) + ',' + confirm + ')',
  )
}

function showPreviewAt(target: { candidate: BlankCandidate; style: DockedStyle }): void {
  ensurePreviewWindow()
  const win = previewWindow
  if (!win || win.isDestroyed()) return
  const sf = scaleOfRect(target.candidate.rect)
  const physical = getDockedRect(target.candidate, target.style, normalWidth(), sf)
  win.setBounds(toDip(physical))
  if (!win.isVisible()) win.showInactive()
  previewVisible = true
  ensureAbove(win, true)
  // 小窗自己要压在虚线框之上，否则拖动时看不清手里的条体
  ensureAbove(miniWindow, true)
}

function clearPreview(): void {
  if (previewVisible) {
    parkPreviewOffscreen()
    previewVisible = false
  }
  snapStage = null
  paintPreview()
}

// ── 原生光标轮询：hover / 拖拽 ──────────────────────────────────────
function startPointerPolling(): void {
  if (pointerTimer) return
  pointerTimer = setInterval(() => pollPointer(), POINTER_POLL_INTERVAL_MS)
}

function stopPointerPolling(): void {
  if (pointerTimer) {
    clearInterval(pointerTimer)
    pointerTimer = null
  }
}

/**
 * 主进程驱动 hover 与拖拽。
 *
 * 为什么不用渲染层 pointer 事件：小窗是 WS_EX_NOACTIVATE + focusable:false，
 * 拖动时窗口在主进程侧移动，渲染层的 pointer capture 会随窗口移动而丢事件；
 * 且窗口最小化/被遮挡时 Chromium 会暂停 rAF（本项目在音效链上踩过同样的坑）。
 * 原生光标 + 左键状态与窗口焦点无关，判定稳定。
 */
function pollPointer(): void {
  const win = miniWindow
  if (!win || win.isDestroyed() || !win.isVisible()) {
    if (dragging) endDrag()
    setHover(false, false)
    return
  }
  let cursor: { x: number; y: number } | null
  let down: boolean
  try {
    cursor = taskbarWidget.getCursorPos()
    down = taskbarWidget.isLeftButtonDown()
  } catch {
    return
  }
  if (!cursor) return

  const rect = toPhysical(win.getBounds())
  const sf = scaleOfRect(rect)
  const inside = pointInRect(cursor, rect)
  const inDrag = pointInDragRegion(cursor, rect, sf)

  if (dragging) {
    if (!down) {
      endDrag()
      return
    }
    win.setPosition(
      Math.round((cursor.x - dragging.offX) / sf),
      Math.round((cursor.y - dragging.offY) / sf),
    )
    updateDragPreview()
    setHover(true, true)
    return
  }

  setHover(inside, inDrag)
  if (down && inDrag) beginDrag(cursor, rect)
}

function beginDrag(cursor: { x: number; y: number }, rect: Rect): void {
  const win = miniWindow
  if (!win || win.isDestroyed()) return
  dragging = { offX: cursor.x - rect.x, offY: cursor.y - rect.y }
  setWidgetState('free')
  syncZOrderGuard()
  positionToFree(win)
  dlog('[mini] 开始拖动播控')
}

function updateDragPreview(): void {
  const win = miniWindow
  if (!win || win.isDestroyed()) return
  if (!taskbarSupportsDocking) {
    clearPreview()
    return
  }
  const sf = currentScale()
  const target = resolveSnapTarget(
    toPhysical(win.getBounds()),
    taskbarPhysical,
    candidates,
    normalWidth(),
    sf,
  )
  if (!target) {
    clearPreview()
    return
  }
  snapStage = target.stage
  showPreviewAt(target)
  paintPreview()
}

function endDrag(): void {
  const win = miniWindow
  dragging = null
  clearPreview()
  if (!win || win.isDestroyed()) return

  const sf = currentScale()
  const target = taskbarSupportsDocking
    ? resolveSnapTarget(toPhysical(win.getBounds()), taskbarPhysical, candidates, normalWidth(), sf)
    : null

  if (target && target.stage === 'confirm') {
    setWidgetState('docked')
    dockedStyle = target.style
    // 吸附落位后把停靠侧记成偏好（汽水 finishDragToDocked → preferredSide = candidate.side）
    savePref({ ...loadPref(), preferredSide: target.candidate.side })
    void applyPresentation({ candidate: target.candidate, style: target.style }, false)
    dlog(`[mini] 已吸附到任务栏${target.candidate.side === 'left' ? '左' : '右'}端空白格`)
  } else {
    setWidgetState('free')
    positionToFree(win)
    dlog('[mini] 已移出任务栏（自由态）')
  }
  syncZOrderGuard()
}

// ── 显示器变化 ──────────────────────────────────────────────────────
function hookDisplayChanges(): void {
  if (displayHooked) return
  displayHooked = true
  const handler = (): void => onDisplayChanged()
  screen.on('display-metrics-changed', handler)
  screen.on('display-removed', handler)
  screen.on('display-added', handler)
}

function onDisplayChanged(): void {
  if (dragging) return
  const win = miniWindow
  if (!win || win.isDestroyed()) return
  if (widgetState === 'docked') {
    // 先按当前 bounds 落一次，再重算候选（汽水 onDisplayChanged 同序）
    win.setBounds(win.getBounds())
    requestBlankPoll()
    return
  }
  positionToFree(win)
  const bounds = win.getBounds()
  if (isVisibleOnAnyDisplay(bounds, workAreasDip())) return
  const nearest = screen.getDisplayNearestPoint({ x: bounds.x, y: bounds.y })
  win.setBounds(clampToWorkArea(bounds, nearest.workArea))
}

// ── 生命周期 ────────────────────────────────────────────────────────
function createWindows(): void {
  // 汽水 Windows 下的窗口初始就是 1×1、show:false，位置完全由首轮 pollBlanks 决定
  // （首轮拿不到候选也会落到自由态）。这里照做：不预先摆位置，避免出现
  // 「先闪一下主屏角落、再跳去任务栏」的两段跳。
  // widgetState 一律从 docked 起——汽水不持久化自由态（见 MiniPref 注释）。
  widgetState = 'docked'

  miniWindow = new BrowserWindow({
    width: 1,
    height: 1,
    frame: false,
    // 不透明窗口：透明合成在本机不可靠，会只画出一条暗色带、内容不可见
    transparent: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    focusable: false,
    hasShadow: false,
    roundedCorners: false,
    show: false,
    backgroundColor: '#1c1e24',
    webPreferences: {
      preload: PRELOAD,
      contextIsolation: true,
      nodeIntegration: false,
      zoomFactor: 1,
      // 任务栏之上时 Chromium 可能把窗口判成被遮挡而停止出帧；关掉节流
      backgroundThrottling: false,
    },
  })
  miniWindow.setAlwaysOnTop(true, 'screen-saver')
  hookSystemMenu(miniWindow)

  try {
    taskbarHwnd = taskbarWidget.findTaskbar()
    taskbarWidget.attachWindow(miniWindow.getNativeWindowHandle(), {
      owner: taskbarHwnd ?? undefined,
    })
  } catch (error) {
    dlog(`[mini] 任务栏挂载失败，退回 Electron 置顶：${String(error)}`)
  }
  try {
    setTheme(taskbarWidget.getTaskbarTheme())
    themeUnsub = taskbarWidget.onTaskbarThemeChanged((next) => setTheme(next))
  } catch (error) {
    dlog(`[mini] 任务栏主题监听失败：${String(error)}`)
  }

  void miniWindow.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(miniHtml()))

  miniWindow.webContents.on('did-finish-load', () => {
    if (!miniWindow || miniWindow.isDestroyed()) return
    pushAll()
    requestBlankPoll()
  })

  miniWindow.once('ready-to-show', () => {
    const win = miniWindow
    if (!win || win.isDestroyed()) return
    if (widgetState === 'free') {
      win.showInactive()
      notifyVisibility()
    }
    ensureAbove(win, true)
    requestBlankPoll()
  })

  miniWindow.on('closed', () => {
    miniWindow = null
    clearPreview()
    themeUnsub?.()
    themeUnsub = null
  })
}

/** 启用（汽水 activate）：建窗 + 起轮询/守护 */
export function createMiniTaskbar(): void {
  if (miniWindow && !miniWindow.isDestroyed()) {
    if (!isMiniTaskbarVisible()) {
      if (widgetState === 'docked') requestBlankPoll()
      else miniWindow.showInactive()
    }
    ensureAbove(miniWindow, true)
    notifyVisibility()
    notifyMainEnabled()
    return
  }
  savePref({ ...loadPref(), enabled: true })
  createWindows()
  hookDisplayChanges()
  startBlankPolling()
  startPointerPolling()
  syncZOrderGuard()
  notifyMainEnabled()
  dlog(
    `[mini] 任务栏快捷播控已创建（${widgetState === 'docked' ? '停靠' : '自由'}，` +
      `variant=${WIDGET_VARIANT}，插件=electron-taskbar-widget）`,
  )
}

/** 停用（汽水 deactivate）：停表 + 销毁窗口，偏好置 enabled=false */
export function closeMiniTaskbar(): void {
  savePref({ ...loadPref(), enabled: false })
  dragging = null
  stopBlankPolling()
  stopPointerPolling()
  if (zOrderTimer) {
    clearInterval(zOrderTimer)
    zOrderTimer = null
  }
  themeUnsub?.()
  themeUnsub = null
  clearPreview()
  resetPresentation(true)
  candidates = []
  stableEdges = new Map()
  taskbarPhysical = null
  taskbarSupportsDocking = true
  widgetState = 'docked'
  hovering = false
  inDragRegion = false
  if (previewWindow && !previewWindow.isDestroyed()) previewWindow.close()
  if (miniWindow && !miniWindow.isDestroyed()) miniWindow.close()
  notifyVisibility()
  notifyMainEnabled()
  dlog('[mini] 任务栏快捷播控已关闭')
}

/** 仅隐藏（不改偏好）：主窗退出时清理用 */
export function destroyMiniTaskbar(): void {
  dragging = null
  stopBlankPolling()
  stopPointerPolling()
  if (zOrderTimer) {
    clearInterval(zOrderTimer)
    zOrderTimer = null
  }
  themeUnsub?.()
  themeUnsub = null
  clearPreview()
  if (previewWindow && !previewWindow.isDestroyed()) previewWindow.close()
  if (miniWindow && !miniWindow.isDestroyed()) miniWindow.close()
  notifyVisibility()
}

export function isMiniTaskbarVisible(): boolean {
  if (!miniWindow || miniWindow.isDestroyed()) return false
  return widgetState === 'free' ? miniWindow.isVisible() : dockedVisible()
}

/**
 * 用户偏好里的启用态。
 * 与 isMiniTaskbarVisible 的区别：停靠态没有空白格时窗口会暂时隐藏，
 * 但功能仍然是「启用」的；设置页开关必须看偏好，不能看窗口此刻可见性。
 */
export function isMiniEnabled(): boolean {
  return loadPref().enabled !== false
}

/** 设置页开关：启用/停用整个功能（内部会落偏好并通知托盘与主窗） */
export function setMiniEnabled(enabled: boolean): void {
  if (enabled) createMiniTaskbar()
  else closeMiniTaskbar()
}

export function toggleMiniTaskbar(): void {
  if (!miniWindow || miniWindow.isDestroyed()) {
    createMiniTaskbar()
    return
  }
  if (isMiniTaskbarVisible()) {
    // 与汽水一致：关闭入口即停用整个功能（含偏好），托盘可再开
    closeMiniTaskbar()
    return
  }
  createMiniTaskbar()
}

/** 启动时按偏好自动开启（汽水 initialize 里的 autoStart 分支） */
export function autoStartMiniTaskbar(): void {
  if (loadPref().enabled === false) {
    dlog('[mini] 偏好为关闭，跳过自动开启')
    return
  }
  createMiniTaskbar()
}

// ── IPC ──────────────────────────────────────────────────────────────
function normalizeMeta(raw: unknown): MiniMeta {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const str = (v: unknown): string => (typeof v === 'string' ? v : '')
  return {
    title: str(o.title),
    artist: str(o.artist),
    cover: str(o.cover),
    playing: o.playing === true,
    liked: o.liked === true,
  }
}

ipcMain.on('mini:update', (_e, raw: unknown) => {
  lastMeta = normalizeMeta(raw)
  send('mini:update', lastMeta)
})

ipcMain.on('mini:lyrics', (_e, raw: unknown) => {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const list = Array.isArray(o.lines) ? o.lines : []
  const lines: Array<{ time: number; text: string }> = []
  for (const item of list) {
    const l = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>
    const time = Number(l.time)
    const text = typeof l.text === 'string' ? l.text : ''
    if (!Number.isFinite(time) || !text) continue
    lines.push({ time, text })
  }
  lastLyrics = { lines }
  send('mini:lyrics', lastLyrics)
})

ipcMain.on('mini:clock', (_e, raw: unknown) => {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const num = (v: unknown): number => (Number.isFinite(Number(v)) ? Number(v) : 0)
  lastClock = {
    position: num(o.position),
    playing: o.playing === true,
    loading: o.loading === true,
    offset: num(o.offset),
  }
  send('mini:clock', lastClock)
})

ipcMain.on('mini:command', (_e, cmd: unknown) => {
  if (cmd !== 'prev' && cmd !== 'next' && cmd !== 'toggle' && cmd !== 'like') return
  const w = getMainWindow()
  if (!w || w.isDestroyed()) return
  w.webContents.send('mini:command', cmd)
})

ipcMain.on('mini:open-main', () => openMainWindow())

// 小窗 ✕：停用整个功能（汽水 handleClose → setEnabled(false)）
ipcMain.on('mini:close', () => closeMiniTaskbar())

// 设置页开关：读取/写入用户偏好。用 invoke 让开关能拿到「落地后的真实值」，
// 而不是先乐观翻转再等下一次推送。
ipcMain.handle('mini:get-enabled', () => isMiniEnabled())
ipcMain.handle('mini:set-enabled', (_e, enabled: unknown) => {
  if (typeof enabled === 'boolean') setMiniEnabled(enabled)
  return isMiniEnabled()
})

// 主窗真正退出时清理（不改用户偏好）
app.on('before-quit', () => destroyMiniTaskbar())

/** 供诊断使用：当前是否处于拖拽中（拖拽由主进程原生驱动） */
export function isMiniDragging(): boolean {
  return !!dragging
}

/** 供诊断使用：只读快照，便于排查「为什么没停靠 / 停在哪一侧」 */
export function miniDebugSnapshot(): {
  widgetState: WidgetState
  dockedStyle: DockedStyle
  candidates: BlankCandidate[]
  taskbar: Rect | null
  snapStage: SnapStage | null
} {
  return {
    widgetState,
    dockedStyle,
    candidates: candidates.map((c) => ({ side: c.side, rect: { ...c.rect } })),
    taskbar: taskbarPhysical ? { ...taskbarPhysical } : null,
    snapStage,
  }
}

/** 供诊断使用：给定 DIP 窗口矩形，判断它是否与任务栏相交（吸附 confirm 的前置条件） */
export function miniIntersectsTaskbar(bounds: Rectangle): boolean {
  if (!taskbarPhysical) return false
  return rectsIntersect(toPhysical(bounds), taskbarPhysical)
}
