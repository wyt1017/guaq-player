// electron-taskbar-widget
//
// 把 Electron 无边框小窗停靠进 Windows 任务栏的最小工具集。全部通过 koffi
// 调用公开 Win32 API（user32.dll / advapi32.dll），不依赖任何私有二进制，可独立发布。
//
// 提供的能力：
//   findTaskbar()           找到主任务栏（Shell_TrayWnd）的 HWND
//   getTaskbarRect()        任务栏矩形（DIP，Electron setBounds 可直接用）
//   findBlanks()            枚举任务栏里的空白区域（可按最小宽度过滤）
//   attachWindow()          给小窗加 TOOLWINDOW/NOACTIVATE 样式并挂到任务栏 HWND
//   ensureAboveTaskbar()    把小窗抬到任务栏之上（建议每 250ms 调一次）
//   ensureTopmost()         把小窗抬到 TOPMOST 组最前（自由态用）
//   getTaskbarTheme()       任务栏深浅色；onTaskbarThemeChanged() 订阅变化
//   getCursorPos()          光标屏幕坐标（物理像素），供原生级 hover/拖拽判定
//   *Physical()             物理像素版矩形/空白格，多屏不同 DPI 下用它
//
// 坐标约定：默认对外矩形是 DIP（与 BrowserWindow.setBounds 一致）；带 Physical
// 后缀的函数返回**物理像素**，调用方须自行用 screen.screenToDipRect 转换。
// 为什么要物理版：GetDpiForWindow 给的是「该窗口自己的 DPI」，跨屏时拿它去除
// 另一屏的坐标会整体缩放错位；物理坐标 + Electron 的 screen 换算才与显示拓扑一致。
//
// 句柄约定：接受 Electron 的 getNativeWindowHandle()（Buffer），也接受 number/bigint。
//
// 平台：仅 Windows。koffi 是**懒加载**的——模块本身可以在任何平台 require，
// 真正调用 API 时才加载 user32/advapi32 并在非 Windows 上抛错。

'use strict'

// ── Win32 常量 ────────────────────────────────────────────────────────
const GW_CHILD = 5
const GW_HWNDNEXT = 2
const GWL_EXSTYLE = -20
const GWLP_HWNDPARENT = -8
const WS_EX_TOOLWINDOW = 0x00000080
const WS_EX_APPWINDOW = 0x00040000
const WS_EX_NOACTIVATE = 0x08000000
const HWND_TOPMOST = -1
const HWND_TOP = 0
const SWP_NOSIZE = 0x0001
const SWP_NOMOVE = 0x0002
const SWP_NOACTIVATE = 0x0010
/** 不改 Z 序，只刷样式（改完 EXSTYLE 必须带它，否则样式不生效） */
const SWP_NOZORDER = 0x0004
const SWP_FRAMECHANGED = 0x0020
/** GetAsyncKeyState 的「当前按下」位；左键虚拟键码 */
const VK_LBUTTON = 0x01
const KEY_DOWN_MASK = 0x8000

const HKEY_CURRENT_USER = 0x80000001
const RRF_RT_REG_DWORD = 0x10
const THEME_KEY = 'Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize'

/** 这些子窗口是容器/噪声，不参与“已占用”判定 */
const IGNORED_CLASSES = new Set([
  'Windows.UI.Composition.DesktopWindowContentBridge',
  'Windows.UI.Core.CoreWindow',
])
/** 不可见但仍占位置的子窗口 */
const FORCE_INCLUDE_CLASSES = new Set(['Start'])

let api = null

/** 懒加载 koffi 与 Win32 函数表；只初始化一次。 */
function getApi() {
  if (api) return api
  if (process.platform !== 'win32') {
    throw new Error('electron-taskbar-widget only supports Windows')
  }

  const koffi = require('koffi')
  const user32 = koffi.load('user32.dll')
  const advapi32 = koffi.load('advapi32.dll')

  const RECT = koffi.struct('RECT', {
    left: 'int32_t',
    top: 'int32_t',
    right: 'int32_t',
    bottom: 'int32_t',
  })

  const POINT = koffi.struct('POINT', { x: 'int32_t', y: 'int32_t' })

  api = {
    RECT,
    POINT,
    FindWindowW: user32.func(
      'uintptr_t FindWindowW(const char16_t *lpClassName, const char16_t *lpWindowName)',
    ),
    GetWindow: user32.func('uintptr_t GetWindow(uintptr_t hWnd, uint32_t uCmd)'),
    GetWindowRect: user32.func('bool GetWindowRect(uintptr_t hWnd, _Out_ RECT *lpRect)'),
    GetClassNameW: user32.func(
      'int GetClassNameW(uintptr_t hWnd, char16_t *lpClassName, int nMaxCount)',
    ),
    IsWindowVisible: user32.func('bool IsWindowVisible(uintptr_t hWnd)'),
    GetWindowLongPtrW: user32.func('intptr_t GetWindowLongPtrW(uintptr_t hWnd, int nIndex)'),
    SetWindowLongPtrW: user32.func(
      'intptr_t SetWindowLongPtrW(uintptr_t hWnd, int nIndex, intptr_t dwNewLong)',
    ),
    SetWindowPos: user32.func(
      'bool SetWindowPos(uintptr_t hWnd, intptr_t hWndInsertAfter, int X, int Y, int cx, int cy, uint32_t uFlags)',
    ),
    GetDpiForWindow: user32.func('uint32_t GetDpiForWindow(uintptr_t hWnd)'),
    GetCursorPos: user32.func('bool GetCursorPos(_Out_ POINT *lpPoint)'),
    GetAsyncKeyState: user32.func('int16_t GetAsyncKeyState(int vKey)'),
    RegGetValueW: advapi32.func(
      'int32_t RegGetValueW(uintptr_t hkey, const char16_t *subkey, const char16_t *value, uint32_t flags, uint32_t *type, void *data, uint32_t *size)',
    ),
  }
  return api
}

// ── 句柄 / 坐标工具 ───────────────────────────────────────────────────
function toHandle(value) {
  if (typeof value === 'number') return value
  if (typeof value === 'bigint') return Number(value)
  if (Buffer.isBuffer(value)) {
    if (value.length >= 8) return Number(value.readBigUInt64LE(0))
    return value.readUInt32LE(0)
  }
  throw new TypeError('handle must be a Buffer (Electron), number or bigint')
}

function scaleFactorOf(hwnd) {
  let dpi = 96
  try {
    dpi = getApi().GetDpiForWindow(hwnd) || 96
  } catch {
    dpi = 96
  }
  return dpi / 96
}

function physicalRectOf(hwnd) {
  const rect = { left: 0, top: 0, right: 0, bottom: 0 }
  if (!getApi().GetWindowRect(hwnd, rect)) return null
  const width = rect.right - rect.left
  const height = rect.bottom - rect.top
  if (width <= 0 || height <= 0) return null
  return { x: rect.left, y: rect.top, width, height }
}

function toDipRect(rect, scale) {
  return {
    x: Math.round(rect.x / scale),
    y: Math.round(rect.y / scale),
    width: Math.round(rect.width / scale),
    height: Math.round(rect.height / scale),
  }
}

function classNameOf(hwnd) {
  const buffer = Buffer.alloc(512)
  const length = getApi().GetClassNameW(hwnd, buffer, 256)
  if (length <= 0) return ''
  return buffer.toString('utf16le', 0, length * 2)
}

// ── 公共 API ──────────────────────────────────────────────────────────
function findTaskbar() {
  const hwnd = getApi().FindWindowW('Shell_TrayWnd', null)
  return hwnd ? Number(hwnd) : null
}

function getWindowRect(handle) {
  const hwnd = toHandle(handle)
  const physical = physicalRectOf(hwnd)
  if (!physical) return null
  return toDipRect(physical, scaleFactorOf(hwnd))
}

/** 任意窗口矩形（物理像素）。跨屏换算请用 Electron screen.screenToDipRect。 */
function getWindowRectPhysical(handle) {
  return physicalRectOf(toHandle(handle))
}

function getTaskbarRect() {
  const taskbar = findTaskbar()
  if (!taskbar) return null
  return getWindowRect(taskbar)
}

/** 主任务栏矩形（物理像素）。 */
function getTaskbarRectPhysical() {
  const taskbar = findTaskbar()
  if (!taskbar) return null
  return physicalRectOf(taskbar)
}

/** 光标屏幕坐标（物理像素）；取不到时返回 null。 */
function getCursorPos() {
  const point = { x: 0, y: 0 }
  if (!getApi().GetCursorPos(point)) return null
  return { x: point.x, y: point.y }
}

/** 鼠标左键当前是否按下（原生级，不依赖窗口消息，NOACTIVATE 窗口也能判）。 */
function isLeftButtonDown() {
  return (getApi().GetAsyncKeyState(VK_LBUTTON) & KEY_DOWN_MASK) !== 0
}

/**
 * 枚举任务栏里的空白区域（物理像素核心实现）。
 *
 * 做法：取 Shell_TrayWnd 的直接子窗口，把可见的（以及 Start 这类不可见但占位的）
 * 子窗口矩形当作“已占用”，求任务栏宽度上的补集。全宽容器与异常大小的
 * CoreWindow 会被忽略。
 *
 * 只在“任务栏左端 / 右端”产出候选：中间缺口（图标与托盘之间）不作为停靠位——
 * 那是任务栏图标增删时最容易漂移的区域，停靠上去会随图标数量左右乱跳。
 *
 * @param {{
 *   minWidth?: number,
 *   excludeHwnds?: Array<Buffer|number|bigint>,
 *   taskbar?: Buffer|number|bigint
 * }} [options] minWidth 单位为**物理像素**
 */
function findBlanksPhysical(options = {}) {
  const taskbar = options.taskbar ? toHandle(options.taskbar) : findTaskbar()
  if (!taskbar) return null

  const taskbarPhysical = physicalRectOf(taskbar)
  if (!taskbarPhysical) return null

  const excluded = new Set((options.excludeHwnds || []).map(toHandle))
  const minWidth = Math.max(0, Number(options.minWidth) || 0)
  const { GetWindow, IsWindowVisible } = getApi()

  const occupied = []
  for (let hwnd = GetWindow(taskbar, GW_CHILD); hwnd; hwnd = GetWindow(hwnd, GW_HWNDNEXT)) {
    if (excluded.has(hwnd)) continue
    const className = classNameOf(hwnd)
    if (IGNORED_CLASSES.has(className)) continue
    if (!IsWindowVisible(hwnd) && !FORCE_INCLUDE_CLASSES.has(className)) continue

    const rect = physicalRectOf(hwnd)
    if (!rect) continue
    if (rect.width >= taskbarPhysical.width) continue
    if (
      rect.y >= taskbarPhysical.y + taskbarPhysical.height ||
      rect.y + rect.height <= taskbarPhysical.y
    ) {
      continue
    }
    occupied.push({ start: rect.x, end: rect.x + rect.width })
  }

  occupied.sort((a, b) => a.start - b.start)
  const merged = []
  for (const interval of occupied) {
    const last = merged[merged.length - 1]
    if (last && interval.start <= last.end) {
      last.end = Math.max(last.end, interval.end)
    } else {
      merged.push({ start: interval.start, end: interval.end })
    }
  }

  const leftEdge = taskbarPhysical.x
  const rightEdge = taskbarPhysical.x + taskbarPhysical.width
  const gaps = []
  let cursor = leftEdge
  for (const interval of merged) {
    if (interval.start > cursor) gaps.push({ start: cursor, end: interval.start })
    cursor = Math.max(cursor, interval.end)
  }
  if (cursor < rightEdge) gaps.push({ start: cursor, end: rightEdge })

  const candidates = []
  for (const gap of gaps) {
    // 只保留贴边缺口：left = 从任务栏最左端起，right = 到任务栏最右端止
    const side = gap.start <= leftEdge ? 'left' : gap.end >= rightEdge ? 'right' : null
    if (!side) continue
    const rect = {
      x: gap.start,
      y: taskbarPhysical.y,
      width: gap.end - gap.start,
      height: taskbarPhysical.height,
    }
    if (rect.width < minWidth) continue
    candidates.push({ side, rect })
  }

  return { taskbar: { handle: taskbar, rect: taskbarPhysical }, candidates }
}

/**
 * 枚举任务栏空白区域（DIP 包装）。minWidth 与返回值均为 DIP。
 * 单屏（同一 scaleFactor）下与物理版等价；多屏混 DPI 请用 findBlanksPhysical。
 *
 * @param {import('./index').FindBlanksOptions} [options]
 * @returns {import('./index').FindBlanksResult | null}
 */
function findBlanks(options = {}) {
  const taskbar = options.taskbar ? toHandle(options.taskbar) : findTaskbar()
  if (!taskbar) return null
  const scale = scaleFactorOf(taskbar)
  const result = findBlanksPhysical({
    ...options,
    taskbar,
    minWidth: Math.round(Math.max(0, Number(options.minWidth) || 0) * scale),
  })
  if (!result) return null
  return {
    taskbar: { handle: result.taskbar.handle, rect: toDipRect(result.taskbar.rect, scale) },
    candidates: result.candidates.map((c) => ({ side: c.side, rect: toDipRect(c.rect, scale) })),
  }
}

function setWidgetStyles(handle) {
  const { GetWindowLongPtrW, SetWindowLongPtrW, SetWindowPos } = getApi()
  const hwnd = toHandle(handle)
  const current = Number(GetWindowLongPtrW(hwnd, GWL_EXSTYLE))
  const next = (current | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE) & ~WS_EX_APPWINDOW
  if (next === current) return
  SetWindowLongPtrW(hwnd, GWL_EXSTYLE, next)
  // 改完扩展样式必须带 SWP_FRAMECHANGED 让系统重算非客户区，否则样式当次不生效
  SetWindowPos(hwnd, 0, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOZORDER | SWP_FRAMECHANGED)
}

function setOwner(handle, owner) {
  getApi().SetWindowLongPtrW(toHandle(handle), GWLP_HWNDPARENT, toHandle(owner))
}

/**
 * 把小窗挂进任务栏：TOOLWINDOW/NOACTIVATE + owner = 任务栏 HWND。
 * owner 关系的意义：小窗始终在任务栏之上，且任务栏隐藏时一起隐藏。
 */
function attachWindow(handle, options = {}) {
  setWidgetStyles(handle)
  const owner = options.owner === undefined ? findTaskbar() : options.owner
  if (owner) setOwner(handle, owner)
}

/**
 * 把小窗抬到任务栏之上。
 *
 * 实现要点（这里曾写反）：SetWindowPos 的 hWndInsertAfter 语义是「插到该窗口之后」，
 * 传任务栏 HWND 等于把自己放到任务栏**下面**，正好与意图相反。真正把它抬上去的是
 * owner 关系（owned window 恒在 owner 之上）+ TOPMOST。所以这里直接用 HWND_TOPMOST
 * 抬到置顶组最前：停靠态由 owner 保证不盖住任务栏自身，自由态则正常浮在应用之上。
 */
function ensureAboveTaskbar(handle, taskbar) {
  const hwnd = toHandle(handle)
  if (!hwnd) return false
  // taskbar 仅用于「任务栏是否存在」的判定：不存在时不必反复抬升
  const owner = taskbar ? toHandle(taskbar) : findTaskbar()
  if (!owner) return false
  return ensureTopmost(hwnd)
}

/** 抬到 TOPMOST 组最前（不动位置尺寸、不抢焦点）。 */
function ensureTopmost(handle) {
  const hwnd = toHandle(handle)
  if (!hwnd) return false
  const flags = SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE
  const { SetWindowPos } = getApi()
  if (SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, flags)) return true
  return !!SetWindowPos(hwnd, HWND_TOP, 0, 0, 0, 0, flags)
}

// ── 任务栏主题（注册表 SystemUsesLightTheme，直接 RegGetValueW） ─────
let themeCache = { value: 'dark', at: 0 }

function readTaskbarTheme() {
  const now = Date.now()
  if (now - themeCache.at < 1000) return themeCache.value
  let value = 'dark'
  try {
    const { RegGetValueW } = getApi()
    const type = Buffer.alloc(4)
    const size = Buffer.alloc(4)
    size.writeUInt32LE(4)
    const data = Buffer.alloc(4)
    const rc = RegGetValueW(
      HKEY_CURRENT_USER,
      THEME_KEY,
      'SystemUsesLightTheme',
      RRF_RT_REG_DWORD,
      type,
      data,
      size,
    )
    if (rc === 0) value = data.readUInt32LE(0) === 1 ? 'light' : 'dark'
  } catch {
    /* 读不到就按深色 */
  }
  themeCache = { value, at: now }
  return value
}

function getTaskbarTheme() {
  return readTaskbarTheme()
}

function onTaskbarThemeChanged(callback) {
  let current = readTaskbarTheme()
  const timer = setInterval(() => {
    const next = readTaskbarTheme()
    if (next !== current) {
      current = next
      callback(next)
    }
  }, 2000)
  if (typeof timer.unref === 'function') timer.unref()
  return () => clearInterval(timer)
}

module.exports = {
  findTaskbar,
  getTaskbarRect,
  getTaskbarRectPhysical,
  getWindowRect,
  getWindowRectPhysical,
  getCursorPos,
  isLeftButtonDown,
  findBlanks,
  findBlanksPhysical,
  setWidgetStyles,
  setOwner,
  attachWindow,
  ensureAboveTaskbar,
  ensureTopmost,
  getTaskbarTheme,
  onTaskbarThemeChanged,
}
