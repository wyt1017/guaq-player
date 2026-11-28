/** 与 Electron 的 Rectangle 同形；所有坐标均为 DIP。 */
export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

/** Electron getNativeWindowHandle() 返回 Buffer；也接受 number/bigint 地址。 */
export type WindowHandle = Buffer | bigint | number

export type TaskbarTheme = 'dark' | 'light'

export interface TaskbarInfo {
  handle: number
  rect: Rect
}

export interface BlankCandidate {
  /** left = 贴着任务栏左端的空白；right = 贴着右端 */
  side: 'left' | 'right'
  rect: Rect
}

export interface FindBlanksOptions {
  /** 只返回宽度不小于该值的空白（DIP） */
  minWidth?: number
  /** 计算空白时需要忽略的窗口（通常传自己的小窗与预览窗） */
  excludeHwnds?: WindowHandle[]
  /** 指定任务栏句柄；默认 Shell_TrayWnd */
  taskbar?: WindowHandle
}

export interface FindBlanksResult {
  taskbar: TaskbarInfo
  candidates: BlankCandidate[]
}

/** findBlanksPhysical 的入参：minWidth 为**物理像素** */
export interface FindBlanksPhysicalOptions extends Omit<FindBlanksOptions, 'minWidth'> {
  minWidth?: number
}

/** findBlanksPhysical 的返回：所有 rect 为**物理像素** */
export interface FindBlanksPhysicalResult {
  taskbar: TaskbarInfo
  candidates: BlankCandidate[]
}

/** 主任务栏 HWND；没有任务栏时返回 null。 */
export function findTaskbar(): number | null

/** 主任务栏矩形（DIP）；没有任务栏时返回 null。 */
export function getTaskbarRect(): Rect | null

/** 主任务栏矩形（物理像素）；多屏混 DPI 时用它 + screen.screenToDipRect。 */
export function getTaskbarRectPhysical(): Rect | null

/** 任意窗口的矩形（DIP）。 */
export function getWindowRect(handle: WindowHandle): Rect | null

/** 任意窗口的矩形（物理像素）。 */
export function getWindowRectPhysical(handle: WindowHandle): Rect | null

/** 光标屏幕坐标（物理像素）；取不到时 null。 */
export function getCursorPos(): { x: number; y: number } | null

/**
 * 鼠标左键当前是否按下。
 * 原生级判定，不依赖窗口消息——WS_EX_NOACTIVATE 的窗口收不到常规捕获，
 * 拖拽结束只能靠它兜底。
 */
export function isLeftButtonDown(): boolean

/**
 * 枚举任务栏空白区域（DIP）。只产出贴任务栏左端 / 右端的缺口，
 * 中间缺口不作为停靠位（图标增删时最易漂移）。竖向任务栏不保证有意义。
 */
export function findBlanks(options?: FindBlanksOptions): FindBlanksResult | null

/** 同 findBlanks，但入参 minWidth 与返回 rect 均为物理像素。 */
export function findBlanksPhysical(
  options?: FindBlanksPhysicalOptions,
): FindBlanksPhysicalResult | null

/** 加 WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE，去掉 WS_EX_APPWINDOW（并刷新窗口样式）。 */
export function setWidgetStyles(handle: WindowHandle): void

/** 设置窗口 owner（SetWindowLongPtr GWLP_HWNDPARENT）。 */
export function setOwner(handle: WindowHandle, owner: WindowHandle): void

/**
 * 一步完成“挂进任务栏”：样式 + owner（默认 owner = 主任务栏）。
 * options.owner 传 null 可只改样式不设 owner。
 */
export function attachWindow(handle: WindowHandle, options?: { owner?: WindowHandle | null }): void

/**
 * 把小窗抬到任务栏之上（实际是抬到 TOPMOST 组最前，靠 owner 关系保证不盖任务栏）。
 * 建议在停靠期间每 250ms 调一次。任务栏不存在时返回 false。
 */
export function ensureAboveTaskbar(handle: WindowHandle, taskbar?: WindowHandle): boolean

/** 抬到 TOPMOST 组最前，不校验任务栏是否存在（自由态用）。 */
export function ensureTopmost(handle: WindowHandle): boolean

/** 任务栏深浅色（注册表 SystemUsesLightTheme）。 */
export function getTaskbarTheme(): TaskbarTheme

/** 订阅任务栏主题变化（2s 轮询），返回取消订阅函数。 */
export function onTaskbarThemeChanged(callback: (theme: TaskbarTheme) => void): () => void
