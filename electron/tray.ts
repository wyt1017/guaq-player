// 系统托盘：常驻任务栏/菜单栏角标，提供播放控制、窗口显隐、退出等操作。
import { app, Menu, nativeImage, Tray } from 'electron'
import { APP_ICON, createWindow, getMainWindow } from './window'

let tray: Tray | null = null

/**
 * 任务栏快捷播控的开关入口。
 * 由 main.ts 注入而不是直接 import miniTaskbar，避免 tray ↔ miniTaskbar 循环依赖。
 */
let miniAccess: { visible: () => boolean; toggle: () => void } | null = null

export function setMiniTaskbarAccess(next: typeof miniAccess): void {
  miniAccess = next
  rebuildMenu()
}

/**
 * 任务栏快捷播控自行变化时刷新勾选态（小窗 ✕ 停用、空白格消失自动隐藏、重新停靠）。
 *
 * 没有这条通道时，用户点小窗 ✕ 关掉播控，托盘那一项仍打着勾——
 * 下一次点它会先走 toggle 再 rebuild，看起来「点了没反应」。
 */
export function refreshTrayMiniState(): void {
  rebuildMenu()
}

// 当前播放状态（缓存起来，刷新菜单时用）
let currentTitle = ''
let currentArtist = ''
let isPlaying = false

/** 通知渲染层执行托盘菜单命令 */
function sendTrayCommand(cmd: 'play-pause' | 'next' | 'prev'): void {
  const w = getMainWindow()
  if (!w || w.isDestroyed()) return
  w.webContents.send('tray:command', cmd)
}

function toggleWindow(): void {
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

/** 重建托盘菜单（播放状态变化时调用） */
function rebuildMenu(): void {
  if (!tray) return
  const playLabel = isPlaying ? '暂停' : '继续播放'

  tray.setContextMenu(
    Menu.buildFromTemplate([
      // 当前歌曲信息（只读显示，不可点击）
      { label: currentTitle || '未在播放', enabled: false },
      { label: currentArtist || '', enabled: false, visible: !!currentArtist },
      { type: 'separator' },
      // 播放控制
      {
        label: '上一首',
        click: () => sendTrayCommand('prev'),
      },
      {
        label: playLabel,
        click: () => sendTrayCommand('play-pause'),
      },
      {
        label: '下一首',
        click: () => sendTrayCommand('next'),
      },
      { type: 'separator' },
      {
        label: '任务栏快捷播控',
        type: 'checkbox',
        checked: miniAccess?.visible() ?? false,
        click: () => {
          miniAccess?.toggle()
          rebuildMenu()
        },
      },
      { label: '显示 / 隐藏窗口', click: toggleWindow },
      { type: 'separator' },
      { label: '退出', click: () => app.quit() },
    ]),
  )
}

export function createTray(): void {
  if (tray) return
  const img = nativeImage.createFromPath(APP_ICON)
  if (img.isEmpty()) {
    console.error('[tray] 图标加载失败:', APP_ICON)
    return
  }
  tray = new Tray(img)

  updateTrayPlayback('', '', false)

  // 左键单击托盘图标：切显隐窗口
  tray.on('click', toggleWindow)
}

/**
 * 更新托盘播放状态。
 *
 * 由渲染层在播放状态变化时调用：切歌、暂停/继续、初始加载都会触发。
 * 更新内容：
 *   1. tooltip 悬停提示：歌名 + 歌手
 *   2. 右键菜单：当前歌曲信息 + 暂停/继续按钮的 label
 */
export function updateTrayPlayback(title: string, artist: string, playing: boolean): void {
  if (!tray) return
  currentTitle = title
  currentArtist = artist
  isPlaying = playing

  // tooltip 悬停提示
  if (title) {
    tray.setToolTip(`${title} - ${artist || '未知歌手'}`)
  } else {
    tray.setToolTip('GUAQ 音乐播放器')
  }

  rebuildMenu()
}
