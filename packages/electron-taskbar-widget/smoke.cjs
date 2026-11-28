// 插件自检：不需要 Electron，直接在 Node 里验证 Win32 查询与窗口挂载。
'use strict'

const koffi = require('koffi')
const widget = require('./index.cjs')

const user32 = koffi.load('user32.dll')
const CreateWindowExW = user32.func(
  'uintptr_t CreateWindowExW(uint32_t exStyle, const char16_t *lpClassName, const char16_t *lpWindowName, uint32_t style, int x, int y, int w, int h, uintptr_t parent, uintptr_t menu, uintptr_t instance, void *param)',
)
const DestroyWindow = user32.func('bool DestroyWindow(uintptr_t hWnd)')
const GetWindowLongPtrW = user32.func('intptr_t GetWindowLongPtrW(uintptr_t hWnd, int nIndex)')

const WS_POPUP = 0x80000000
const GWL_EXSTYLE = -20
const WS_EX_TOOLWINDOW = 0x00000080
const WS_EX_NOACTIVATE = 0x08000000

console.log('[smoke] findTaskbar =', widget.findTaskbar())
console.log('[smoke] taskbarRect =', widget.getTaskbarRect())
console.log('[smoke] theme =', widget.getTaskbarTheme())
console.log('[smoke] blanks =', JSON.stringify(widget.findBlanks({ minWidth: 100 })))

const hwnd = CreateWindowExW(
  0,
  'STATIC',
  'taskbar-widget-smoke',
  WS_POPUP,
  0,
  0,
  120,
  40,
  0,
  0,
  0,
  null,
)
console.log('[smoke] dummy hwnd =', hwnd)
if (hwnd) {
  widget.attachWindow(hwnd)
  const style = Number(GetWindowLongPtrW(hwnd, GWL_EXSTYLE))
  console.log(
    '[smoke] exstyle toolwindow =',
    (style & WS_EX_TOOLWINDOW) !== 0,
    'noactivate =',
    (style & WS_EX_NOACTIVATE) !== 0,
  )
  console.log('[smoke] windowRect =', widget.getWindowRect(hwnd))
  console.log('[smoke] ensureAboveTaskbar =', widget.ensureAboveTaskbar(hwnd))
  DestroyWindow(hwnd)
}
