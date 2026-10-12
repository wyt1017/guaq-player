// 桌面歌词浮窗：独立透明置顶小窗。默认鼠标穿透（锁定），可在设置里解锁拖动移动。
// 样式（字号/颜色/单双行/锁定）由主窗渲染层经 lyric:prefs IPC 推送，浮窗用 CSS 变量热更。
import { BrowserWindow, globalShortcut, ipcMain, screen } from 'electron'
import { PRELOAD } from './window'

let lyricWindow: BrowserWindow | null = null

// 歌词浮窗当前样式偏好（可持久化、可拖动、可改色改字号）。
interface LyricPrefs {
  /** single=只显示当前句；double=上一/当前/下一 */
  mode: 'single' | 'double'
  /** 当前句字号 px */
  fontSize: number
  /** 当前句颜色 */
  cur: string
  /** 上下句（次要行）颜色 */
  dim: string
  /** true=锁定鼠标穿透（不挡操作）；false=解锁可拖动移动 */
  locked: boolean
}
const LYRIC_DEFAULT_PREFS: LyricPrefs = {
  mode: 'double',
  fontSize: 22,
  cur: '#ffffff',
  dim: '#aab2bd',
  locked: true,
}
let lyricPrefs: LyricPrefs = { ...LYRIC_DEFAULT_PREFS }

/**
 * 歌词浮窗 HTML。由于浮窗内容是内联 data URL，初始偏好通过注入到页面脚本里
 * 的 LYRIC_INIT 常量传递；运行时再由主进程 did-finish-load / lyric:prefs 推送最新值。
 */
function lyricHtml(initial: LyricPrefs): string {
  const initScript = `window.LYRIC_INIT=${JSON.stringify({
    mode: initial.mode,
    fontSize: initial.fontSize,
    cur: initial.cur,
    dim: initial.dim,
    locked: initial.locked,
  })};`
  return `<!doctype html>
<meta charset="utf-8">
<style>
*{ box-sizing:border-box; user-select:none }
html,body{ margin:0; height:100%; background:transparent; overflow:hidden;
  font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif; }
/* 解锁拖动态：整窗可拖（app-region 会接管鼠标，正好让解锁时把窗口拖到任意位置） */
body.draggable{ -webkit-app-region: drag; }
.wrap{ height:100%; display:flex; flex-direction:column; justify-content:center;
  align-items:center; gap:5px; padding:6px 16px; text-align:center;
  background:rgba(6,6,12,.32); backdrop-filter:blur(6px);
  border:1px solid rgba(255,255,255,.08); border-radius:14px; }
.row{ transition:all .28s ease; white-space:nowrap; max-width:100%; overflow:hidden;
  text-overflow:ellipsis; line-height:1.4; }
.row.dim{ color:var(--lk-dim,#ffffff73); font-size:calc(var(--lk-fs,22px) * .72); }
.row.cur{ color:var(--lk-cur,#ffffff); font-size:var(--lk-fs,22px); font-weight:700;
  text-shadow:0 0 10px var(--lk-glow,#8ab4ffd9); }
.row.hint{ color:var(--lk-dim,#ffffff73); font-size:calc(var(--lk-fs,22px) * .64); }
/* 行数控制：单行=只显示当前句；双行=当前句+下一句（上一句隐藏） */
body.single #prev, body.single #next { display: none; }
body.double #prev { display: none; }
</style>
<div class="wrap">
  <div id="prev" class="row dim"></div>
  <div id="cur"  class="row cur"></div>
  <div id="next" class="row dim"></div>
</div>
<script>
  ${initScript}
  var root = document.documentElement;
  // 应用样式偏好：字号/颜色/单行/锁定拖动
  function applyPref(prefs){
    if(!prefs) return;
    var fs = prefs.fontSize || 22;
    root.style.setProperty('--lk-fs', fs + 'px');
    root.style.setProperty('--lk-cur', prefs.cur || '#ffffff');
    root.style.setProperty('--lk-dim', prefs.dim || 'rgba(255,255,255,.72)');
    root.style.setProperty('--lk-glow', (prefs.cur || '#ffffff') + '80');
    document.body.classList.toggle('single', prefs.mode === 'single');
    document.body.classList.toggle('double', prefs.mode !== 'single');
    document.body.classList.toggle('draggable', !!prefs.locked === false);
  }
  function $(id){ return document.getElementById(id); }
  function render(d){
    d = d || {};
    fill('prev', d.prev || '');
    fill('cur', d.line || '', 'cur', d.playing ? '…' : '桌面歌词');
    fill('next', d.next || '');
  }
  function fill(id, txt, cls, fallback){
    var el = $(id); if(!el) return;
    var s = (txt && String(txt).trim()) ? txt : (id==='cur' ? (fallback || '') : '');
    el.textContent = s;
    el.className = 'row ' + (id==='cur' ? (s==='' ? 'hint' : cls) : 'dim');
  }
  applyPref(window.LYRIC_INIT || {});
  if (window.guaq && window.guaq.onLyric) window.guaq.onLyric(render);
  if (window.guaq && window.guaq.onLyricPrefs) window.guaq.onLyricPrefs(applyPref);
</script>`
}

// 把当前偏好推给浮窗（颜色/字号/单行/锁定）
function sendLyricPrefs(): void {
  if (!lyricWindow || !lyricWindow.webContents || lyricWindow.webContents.isDestroyed()) return
  lyricWindow.webContents.send('lyric:prefs', { ...lyricPrefs })
}

// 歌词由主窗按行下发（上一/当前/下一），浮窗直接展示这三行。
function createLyricWindow(): void {
  if (lyricWindow) return
  lyricWindow = new BrowserWindow({
    width: 560,
    height: 120,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    focusable: false,
    hasShadow: false,
    webPreferences: {
      // 复用同 preload，浮窗页才能通过 window.guaq.onLyric 接收歌词
      preload: PRELOAD,
      contextIsolation: true,
      nodeIntegration: false,
    },
  })
  lyricWindow.setAlwaysOnTop(true, 'screen-saver')
  // 默认锁定穿透（可选拖动态由预置/设置决定）
  lyricWindow.setIgnoreMouseEvents(lyricPrefs.locked, { forward: true })
  // 横条落在主屏底部居中，避免与主界面重叠
  const { width: screenW, height: screenH } = screen.getPrimaryDisplay().workAreaSize
  const [w, h] = lyricWindow.getSize()
  lyricWindow.setPosition(Math.round((screenW - w) / 2), screenH - h - 40)

  const url = 'data:text/html;charset=utf-8,' + encodeURIComponent(lyricHtml(lyricPrefs))
  void lyricWindow.loadURL(url)

  lyricWindow.webContents.on('did-finish-load', () => sendLyricPrefs())

  lyricWindow.on('closed', () => {
    lyricWindow = null
  })
}

/** 桌面歌词载荷：上一句/当前句/下一句，由主窗渲染进程算好下推 */
interface LyricPayload {
  prev?: string
  line?: string
  next?: string
  playing: boolean
}

// 显示/隐藏浮窗；不存在则先创建
function toggleLyric(): void {
  if (!lyricWindow) {
    createLyricWindow()
    return
  }
  if (lyricWindow.isVisible()) lyricWindow.hide()
  else lyricWindow.showInactive()
}

/** 关闭浮窗（主窗关闭时调用，避免只剩置顶浮窗导致 window-all-closed 不触发） */
export function closeLyricWindow(): void {
  if (lyricWindow && !lyricWindow.isDestroyed()) lyricWindow.close()
}

/** 注册桌面歌词相关的全局热键与退出清理 */
export function registerLyricShortcuts(): void {
  // 全局热键：Ctrl/Cmd+Shift+L 快速开关桌面歌词（不依赖主窗焦点）
  globalShortcut.register('CommandOrControl+Shift+L', () => toggleLyric())
  process.on('will-quit', () => globalShortcut.unregisterAll())
}

// 桌面歌词开关（供渲染层按钮 / 主窗体内部快捷键调用）
ipcMain.on('lyric:toggle', () => toggleLyric())

// 主窗按行（上一/当前/下一）下发当前歌词快照给浮窗
ipcMain.on('lyric:set', (_e, payload: Partial<LyricPayload>) => {
  if (!lyricWindow || !lyricWindow.webContents || lyricWindow.isDestroyed()) return
  if (!lyricWindow.isVisible()) return
  lyricWindow.webContents.send('lyric:data', {
    prev: payload.prev,
    line: payload.line,
    next: payload.next,
    playing: !!payload.playing,
  })
})

// 主窗渲染层（右键按钮弹出的设置）推来歌词偏好：改颜色/字号/单双行/锁定。
// 锁定状态直接影响鼠标穿透（解锁后可拖动移动），并同步推给浮窗热更样式。
ipcMain.on('lyric:prefs', (_e, prefs: Partial<LyricPrefs>) => {
  lyricPrefs = { ...lyricPrefs, ...(prefs ?? {}) }
  if (lyricWindow && !lyricWindow.isDestroyed()) {
    lyricWindow.setIgnoreMouseEvents(lyricPrefs.locked, { forward: true })
  }
  sendLyricPrefs()
})
