// mini-window-smoke 的 Electron 侧入口（被 esbuild 打成一个 cjs 再由 electron 执行）。
//
// 单独成文件而不是内联字符串：内联时要在外层模板串里再嵌模板串，
// 反引号会把字符串提前截断（第一版就这么挂了），排查成本比多一个文件高得多。
import { app, BrowserWindow, screen } from 'electron'
import { writeFileSync } from 'node:fs'
import { createMiniTaskbar, miniDebugSnapshot } from '../electron/miniTaskbar.ts'

// 必须在 ready 之前改，否则偏好文件会落到真实 userData（污染用户的开关状态）
app.setPath('userData', String(process.env.MINI_SMOKE_USERDATA || app.getPath('userData')))

const KEEP = process.env.MINI_SMOKE_KEEP === '1'
const WAIT_MS = Number(process.env.MINI_SMOKE_WAIT_MS || 2200)

/** 本进程只会建出自家的播控窗，取第一个存活窗口即可 */
function pickWidget() {
  return BrowserWindow.getAllWindows().find((w) => !w.isDestroyed())
}

/**
 * 探针：小窗是 data: URL 的内联 HTML，preload 是否注入、内联脚本是否跑完，
 * 只能从页面内部问。没注入时界面照样显示，但所有按钮点了没反应。
 */
function probePage(win) {
  return win.webContents.executeJavaScript(`(function () {
    var g = window.guaq
    function box(sel) {
      var el = document.querySelector(sel)
      if (!el) return null
      var r = el.getBoundingClientRect()
      var cs = getComputedStyle(el)
      return {
        sel: sel, x: Math.round(r.left), y: Math.round(r.top),
        w: Math.round(r.width), h: Math.round(r.height),
        display: cs.display, opacity: cs.opacity, visibility: cs.visibility,
        color: cs.color, bg: cs.backgroundColor, text: (el.textContent || '').slice(0, 12),
      }
    }
    var out = {
      hasBridge: typeof g === 'object' && g !== null,
      hasMini: !!(g && g.mini),
      methods: g && g.mini ? Object.keys(g.mini) : [],
      variant: document.body.getAttribute('data-variant'),
      theme: document.body.getAttribute('data-theme'),
      mode: document.body.getAttribute('data-widget-state'),
      bodyW: document.body.clientWidth,
      bodyH: document.body.clientHeight,
      title: (document.getElementById('title') || {}).textContent || '',
      playIcon: ((document.getElementById('play') || {}).innerHTML || '').length > 0,
      lyricNode: !!document.getElementById('lyricPlayed'),
      boxes: [
        box('.wrapper'), box('.container'), box('.main-wrapper'),
        box('.cover-wrapper'), box('.cover'), box('.info-wrapper'),
        box('.title'), box('.lyric-wrapper'), box('.action-wrapper'), box('#play')
      ].filter(Boolean),
    }
    return out
  })()`)
}

app.whenReady().then(async () => {
  createMiniTaskbar()
  await new Promise((resolve) => setTimeout(resolve, Number(process.env.MINI_SMOKE_WAIT_MS || 2200)))

  const win = pickWidget()
  const snap = miniDebugSnapshot()

  // 诊断用：把页面刷成不透明纯色。屏幕上若出现色条，说明窗口合成正常、
  // 之前看不到只是内容太淡；若依然看不到，就是窗口没被 DWM 画出来。
  const bg = process.env.MINI_SMOKE_BG
  if (win && bg) {
    await win.webContents.executeJavaScript(
      `document.documentElement.style.background='${bg}'; document.body.style.background='${bg}';`,
    )
    await new Promise((resolve) => setTimeout(resolve, 600))
  }

  let probe = null
  let probeError = ''
  if (win) {
    try {
      probe = await probePage(win)
    } catch (error) {
      probeError = String(error).split('\n')[0]
    }
    // 页面自认为画了什么，只有 capturePage 说了算：它绕开窗口合成层，
    // 拿到的是 webContents 的实际位图。若这里正常而屏幕上全黑，
    // 问题就在 DWM/透明窗口合成，而不是 CSS。
    const shotPath = process.env.MINI_SMOKE_SHOT
    if (shotPath) {
      try {
        const image = await win.webContents.capturePage()
        writeFileSync(shotPath, image.toPNG())
      } catch (error) {
        probeError = (probeError ? probeError + ' | ' : '') + 'capture: ' + String(error).split('\n')[0]
      }
    }
  }

  const report = {
    taskbarPhysical: snap.taskbar,
    candidates: snap.candidates,
    widgetState: snap.widgetState,
    dockedStyle: snap.dockedStyle,
    windowBoundsDip: win ? win.getBounds() : null,
    windowVisible: win ? win.isVisible() : null,
    windowOpacity: win ? win.getOpacity() : null,
    windowPhysical: win ? screen.dipToScreenRect(null, win.getBounds()) : null,
    probe,
    probeError,
  }
  console.log('[mini-smoke] ' + JSON.stringify(report))
  if (!KEEP) app.exit(0)
})
