// 系统托盘：常驻任务栏/菜单栏角标，提供显示窗口、最小化到托盘、退出等操作。
import { app, Menu, nativeImage, Tray } from 'electron'
import { APP_ICON, createWindow, getMainWindow } from './window'

let tray: Tray | null = null

export function createTray(): void {
  if (tray) return
  const img = nativeImage.createFromPath(APP_ICON)
  if (img.isEmpty()) {
    console.error('[tray] 图标加载失败:', APP_ICON)
    return
  }
  tray = new Tray(img)

  const toggleWindow = () => {
    const w = getMainWindow()
    if (!w) {
      createWindow()
      return
    }
    if (w.isVisible() && !w.isMinimized()) {
      w.hide()
    } else {
      if (w.isMinimized()) w.restore()
      w.show()
      w.focus()
    }
  }

  tray.setToolTip('GUAQ 音乐播放器')
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: '显示 / 隐藏窗口', click: toggleWindow },
      { type: 'separator' },
      { label: '退出', click: () => app.quit() },
    ]),
  )
  // 左键单击托盘图标：切显隐窗口
  tray.on('click', toggleWindow)
}
