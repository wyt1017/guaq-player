// Electron 主进程装配：app 生命周期 + 各功能模块注册。
// 各模块职责：window(主窗口/窗口控制) · tray(托盘) · lyricWindow(桌面歌词) ·
// musicHost(音乐 API/封面代理) · audioResolve(取源落地) · mediaProtocol(guaq-media 协议) ·
// audioCache(音频缓存) · log(日志)。
import { app, BrowserWindow, ipcMain, nativeImage } from 'electron'
import { join } from 'node:path'
import { registerMediaProtocol } from './mediaProtocol'
import { registerBackgroundIpc } from './background'
import { registerAudioResolveIpc } from './audioResolve'
import { registerMusicHostIpc } from './musicHost'
import { registerCloudIpc } from './cloudHost'
import { registerUpdateIpc } from './updater'
import { cleanupPartFiles, enforceCacheLimit } from './audioCache'
import {
  APP_ICON,
  createWindow,
  getMainWindow,
  isDev,
  registerWindowControlIpc,
  setMainWindowCloseHook,
} from './window'
import { createTray, refreshTrayMiniState, setMiniTaskbarAccess, updateTrayPlayback } from './tray'
import { closeLyricWindow, registerLyricShortcuts } from './lyricWindow'
import {
  autoStartMiniTaskbar,
  destroyMiniTaskbar,
  isMiniTaskbarVisible,
  setMiniVisibilityListener,
  toggleMiniTaskbar,
} from './miniTaskbar'

// 本机（部分 Windows 显卡/驱动）Chromium GPU 合成器存在缺陷：窗口被遮挡后
// 恢复时只更新左上角局部区域，其余区域停留黑帧。改用 GPU 光栅 + 软件合成，
// 实测界面完整渲染，音乐播放器 UI 负载下无可感知性能差异。
app.commandLine.appendSwitch('disable-gpu-compositing')

// Electron 默认把 userData 放在 %APPDATA%\<productName>。开发期改到项目内的
// .electron-data，避免污染系统目录，也让"清缓存"变成删一个文件夹。
if (isDev) {
  app.setPath('userData', join(__dirname, '../.electron-data'))
  app.setPath('sessionData', join(__dirname, '../.electron-data/session'))
}

// ── 单实例：再次启动时聚焦已有窗口 ──
// 必须在 app ready（whenReady 回调注册）之前完成判定：若放到文件末尾，第二个
// 实例在锁检查前就已注册好 ready 回调，启动期存在「重复实例/双窗」竞态。
// 但**必须排在 setPath('userData') 之后**：单实例锁是 userData 目录下的 lockfile，
// 若在 setPath 之前判定，锁会落在默认的 %APPDATA%\<productName>，在受限环境
// （沙箱 / 无写权限）里创建锁文件被拒（Error code: 5）会让主进程启动即退出。
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    const w = getMainWindow()
    if (!w) return
    if (w.isMinimized()) w.restore()
    w.focus()
  })
}

app.whenReady().then(() => {
  void cleanupPartFiles()
  void enforceCacheLimit()
  registerMediaProtocol()
  registerAudioResolveIpc()
  registerBackgroundIpc()
  registerMusicHostIpc()
  registerCloudIpc()
  registerUpdateIpc()
  registerWindowControlIpc()
  // 托盘播放状态更新：渲染层切歌/暂停时通知主进程刷新菜单和 tooltip。
  // payload 必须判空：跨进程消息不做运行时校验，渲染端传 null 时直接解构
  // 会在主进程抛异常（主进程异常不像渲染层有 ErrorBoundary 兜）。
  ipcMain.on(
    'tray:update',
    (_e, payload: { title?: string; artist?: string; playing?: boolean } | null) => {
      updateTrayPlayback(payload?.title ?? '', payload?.artist ?? '', !!payload?.playing)
    },
  )
  // 主窗关闭时把桌面歌词浮窗与任务栏快捷播控一并关掉；否则只剩这些独立置顶窗口
  // 存在，window-all-closed 不会触发，音乐随主窗渲染层销毁而停、浮窗却还留在桌面上。
  // 用 destroy 而不是 close：close 会把用户偏好写成「已停用」，下次启动就不自动开了。
  setMainWindowCloseHook(() => {
    closeLyricWindow()
    destroyMiniTaskbar()
  })
  createWindow()
  createTray()
  // 托盘菜单里的开关（注入而非互相 import，避免模块循环依赖）
  setMiniTaskbarAccess({ visible: isMiniTaskbarVisible, toggle: toggleMiniTaskbar })
  // 小窗自身显隐变化（✕ 停用 / 无空白格自动隐藏 / 重新停靠）时同步托盘勾选态
  setMiniVisibilityListener(refreshTrayMiniState)
  // 任务栏快捷播控：按偏好自动开启（用户点过小窗 ✕ 则记住关闭），不依赖主界面是否可见
  autoStartMiniTaskbar()
  registerLyricShortcuts()

  // macOS：点击 Dock 图标时若无窗口则新建；并设置 Dock 图标
  if (process.platform === 'darwin' && !app.dock.isVisible()) {
    try {
      app.dock.setIcon(nativeImage.createFromPath(APP_ICON))
    } catch {
      /* Dock 图标设置失败不影响运行 */
    }
  }
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
