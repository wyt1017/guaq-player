// 主窗口：创建、就绪显示兜底、标题栏窗口控制 IPC。
import { app, BrowserWindow, ipcMain, shell } from 'electron'
import { join } from 'node:path'
import { dlog } from './log'

const isDev = !app.isPackaged
/** 仅当显式声明该环境变量时才连 Vite dev server（开发热更）；否则一律加载 dist 产物 */
const DEV_URL = process.env.VITE_DEV_SERVER_URL
const RENDERER_DIST = join(__dirname, '../dist')
const PRELOAD = join(__dirname, 'preload.cjs')

/** 应用图标（窗口 + 系统托盘 + Dock），由 build-electron.mjs 从 electron/assets 拷贝到 dist-electron/assets */
export const APP_ICON = join(__dirname, 'assets/icon.png')

export { PRELOAD, isDev }

let mainWindow: BrowserWindow | null = null

// 主窗关闭钩子：由上层注册（用于把桌面歌词浮窗一并关掉）。
// 浮窗若只剩自己一个独立置顶窗口存在，window-all-closed 不会触发，
// 音乐随主窗渲染层销毁而停、歌词却还浮在桌面上。
let onMainWindowClose: (() => void) | null = null
export function setMainWindowCloseHook(cb: (() => void) | null): void {
  onMainWindowClose = cb
}

export function getMainWindow(): BrowserWindow | null {
  return mainWindow
}

export function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 620,
    show: false,
    backgroundColor: '#05050a',
    // 自定义应用图标：任务栏/窗口切换器上显示
    icon: process.platform === 'darwin' ? undefined : APP_ICON,
    titleBarStyle: 'hidden',
    // 不启用系统 Window Controls Overlay：它自带的浅色背景控件条压在深色玻璃
    // 界面右上角非常突兀，还会盖住渲染层自绘的 .win-ctrls 按钮。窗口控制
    // 全部走渲染层自绘按钮（win:minimize / win:toggle-maximize / win:close）。
    // macOS 保留 overlay 以维持 traffic lights 的既有行为。
    titleBarOverlay: process.platform === 'darwin',
    trafficLightPosition: { x: 14, y: 18 },
    webPreferences: {
      preload: PRELOAD,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  })

  // 等待首屏真正渲染出来再显示，避免白闪
  mainWindow.once('ready-to-show', () => {
    mainWindow?.show()
    dlog('[win] ready-to-show，已显示窗口')
  })
  // 兜底：若 1.5s 内未 ready-to-show（页面渲染异常/首帧未就绪等），强制显示，
  // 避免窗口永久隐藏导致看起来「没启动」。
  // 定时器要在窗口 closed 时清掉：秒开秒关的会话里留着它只是空跑一次回调
  //（isDestroyed 守卫能防崩溃，但清掉更干净）。
  const showTimer = setTimeout(() => {
    const w = mainWindow
    if (w && !w.isDestroyed() && !w.isVisible()) {
      w.show()
      dlog('[win] 超时兜底显示窗口')
    }
  }, 1500)
  mainWindow.once('closed', () => clearTimeout(showTimer))

  // 调试「没声音」：把渲染层 console 转发到主进程终端，方便一起排障。
  //
  // **必须限长**：Chromium 自己的警告会把超大字符串内嵌在消息里，最典型的是
  //   `MediaImage src exceeds maximum URL length: data:image/jpg;base64,<整张封面>`
  // ——实测单条 7,749,374 字符，28 条把 dev-desktop.log 撑到 91MB，终端等于刷屏。
  // 这类消息对排障毫无价值（有效信息全在冒号之前），故截断。
  // 注意这是**第二道防线**：根因（不该产生超长 data URL）已在
  // `src/hooks/useMediaSession.ts` 修掉；这里保证今后任何来源的超长消息都伤不到终端。
  const MAX_RENDERER_LOG_CHARS = 500
  mainWindow.webContents.on(
    'console-message',
    (_event: unknown, level: number, message?: string, line?: number) => {
      const loc = line ? `[${line}] ` : ''
      const text = message ?? ''
      const shown =
        text.length > MAX_RENDERER_LOG_CHARS
          ? `${text.slice(0, MAX_RENDERER_LOG_CHARS)}…(已截断，原长 ${text.length} 字符)`
          : text
      console.log(`[renderer]${loc}${shown} (level=${level})`)
    },
  )

  // 站外链接一律交给系统浏览器，不在应用内开新窗
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url)
    return { action: 'deny' }
  })

  // 仅当显式声明了 Vite dev server 地址才连 dev server（开发热更时）。
  // 否则一律加载已构建的 dist 产物——loadFile 直接用绝对路径，
  // 避免拿 file: URL 再走 loadURL 那套字符串处理导致的 ERR_FILE_NOT_FOUND。
  if (isDev && DEV_URL) {
    void mainWindow.loadURL(DEV_URL)
  } else {
    void mainWindow.loadFile(join(RENDERER_DIST, 'index.html'))
  }

  mainWindow.on('close', () => onMainWindowClose?.())
  mainWindow.on('closed', () => {
    mainWindow = null
  })
}

// ── 自定义标题栏的窗口控制 ──────────────────────────────────────────
// titleBarStyle: 'hidden' 后系统标题栏被隐藏，需自行提供最小化/最大化/关闭。
// preload 侧用 ipcRenderer.invoke 调用，这里必须用 ipcMain.handle 注册——
// invoke 只认 handle，on 注册的监听收不到 invoke 消息（按钮会无效）。
export function registerWindowControlIpc(): void {
  ipcMain.handle('win:minimize', () => mainWindow?.minimize())
  ipcMain.handle('win:toggle-maximize', () => {
    if (!mainWindow) return false
    if (mainWindow.isMaximized()) mainWindow.unmaximize()
    else mainWindow.maximize()
    return mainWindow.isMaximized()
  })
  ipcMain.handle('win:close', () => mainWindow?.close())
}
