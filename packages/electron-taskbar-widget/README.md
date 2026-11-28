# electron-taskbar-widget

把 Electron 无边框小窗停靠进 Windows 任务栏的最小工具集。全部通过 [koffi](https://koffi.dev/) 调用公开的 Win32 API（`user32.dll`），**不依赖任何私有二进制**，可独立发布。

> 它不是 Windows DeskBand（那套 API 早已废弃），而是把窗口挂成任务栏的 owned window、定位到任务栏里的空白区域，并在停靠期间持续维持 z-order。

## 能力

| API | 说明 |
| --- | --- |
| `findTaskbar()` | 找到主任务栏 `Shell_TrayWnd` 的 HWND |
| `getTaskbarRect()` | 任务栏矩形（DIP） |
| `findBlanks(options?)` | 枚举任务栏里的空白区域（DIP，可按最小宽度过滤） |
| `attachWindow(handle, options?)` | 加 `WS_EX_TOOLWINDOW｜WS_EX_NOACTIVATE` 并设任务栏为 owner |
| `ensureAboveTaskbar(handle, taskbar?)` | 把窗口抬到任务栏之上（建议每 250ms 调一次） |
| `getTaskbarTheme()` | 任务栏深浅色 |
| `onTaskbarThemeChanged(cb)` | 订阅任务栏主题变化（2s 轮询） |
| `getWindowRect(handle)` | 任意窗口矩形（DIP） |

所有矩形坐标都是 **DIP**，可直接传给 `BrowserWindow.setBounds()`。句柄接受 Electron 的
`win.getNativeWindowHandle()`（Buffer），也接受 `number` / `bigint`。

## 安装

```bash
npm i electron-taskbar-widget
```

> Windows only。koffi 会按平台安装对应的预编译包（`@koromix/koffi-win32-x64` 等）。

## 快速开始

```js
const { BrowserWindow } = require('electron')
const taskbar = require('electron-taskbar-widget')

const win = new BrowserWindow({
  width: 388,
  height: 40,
  frame: false,
  transparent: true,
  resizable: false,
  skipTaskbar: true,
  alwaysOnTop: true,
  focusable: false,
  show: false,
})

win.once('ready-to-show', () => {
  // 1. 挂进任务栏（样式 + owner）
  taskbar.attachWindow(win.getNativeWindowHandle())

  // 2. 找一个至少 388 DIP 宽的空白格，停靠进去
  const result = taskbar.findBlanks({ minWidth: 388 })
  const target = result?.candidates[0]?.rect
  if (target) {
    win.setBounds({
      x: target.x + 12,
      y: target.y + Math.round((target.height - 40) / 2),
      width: 388,
      height: 40,
    })
  }

  win.showInactive()

  // 3. 停靠期间持续维持置顶（任务栏重绘会把自己压下去）
  setInterval(() => taskbar.ensureAboveTaskbar(win.getNativeWindowHandle()), 250)
})
```

拖拽/虚线预览建议自己用 Electron 的 `pointer` 事件实现：

- 拖动时调 `findBlanks()` 取目标空白格，在自己的位置画一个虚线预览窗；
- 松手时若窗口与 `getTaskbarRect()` 相交就 `setBounds` 到空白格，否则留在原地。

## API 细节

### `findBlanks(options?)`

```ts
findBlanks({
  minWidth?: number,              // 只返回宽度 >= minWidth 的空白（DIP）
  excludeHwnds?: WindowHandle[],  // 计算时忽略的窗口（自己的小窗/预览窗）
  taskbar?: WindowHandle,         // 默认 Shell_TrayWnd
}): {
  taskbar: { handle: number; rect: Rect }
  candidates: Array<{ side: 'left' | 'right'; rect: Rect }>
} | null
```

实现方式：取 `Shell_TrayWnd` 的直接子窗口，把可见的（以及 `Start` 这类不可见但占位的）
子窗口矩形当作“已占用”，求任务栏宽度上的补集。全宽容器
（`Windows.UI.Composition.DesktopWindowContentBridge`）与异常大小的 `CoreWindow` 会被忽略。
横向任务栏才有意义；竖向任务栏请自行回退。

### `attachWindow(handle, { owner }?)`

- 样式：`WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE`，去掉 `WS_EX_APPWINDOW`；
- owner：默认主任务栏。owned window 会始终在任务栏之上，并跟随任务栏隐藏；
- 传 `{ owner: null }` 可以只改样式。

### `ensureAboveTaskbar(handle, taskbar?)`

内部优先 `SetWindowPos(handle, taskbar, …, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE)`，
失败再退 `HWND_TOPMOST`。任务栏刷新层级后会把自己的窗口压下去，所以需要周期性调用。

### 主题

读取注册表 `HKCU\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize`
的 `SystemUsesLightTheme`。`onTaskbarThemeChanged` 用 2 秒轮询（注册表没有轻量的 Node 变更通知）。

## 已知限制

- 只支持 Windows；非 Windows 加载即抛错。
- 任务栏空白格是“矩形补集”的近似，任务栏 UI 大改（例如未来 Windows 版本更换外壳）可能失准。
- 不支持竖向任务栏（宽度不够放横向条体）。
- 没有接管原生拖拽/悬停消息；拖拽请在渲染层用 pointer 事件，窗口位置由主进程落地。

## 许可

MIT。仅使用公开 Win32 API，不包含任何第三方应用的二进制。
