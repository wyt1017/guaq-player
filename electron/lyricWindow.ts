// 桌面歌词浮窗：独立透明置顶小窗。默认鼠标穿透（锁定），可在设置里解锁拖动移动。
// 样式（字号/颜色/单双行/锁定）由主窗渲染层经 lyric:prefs IPC 推送，浮窗用 CSS 变量热更。
import { BrowserWindow, globalShortcut, ipcMain, screen } from 'electron'
import { PRELOAD, getMainWindow } from './window'

let lyricWindow: BrowserWindow | null = null
// 浮窗开关的显式状态（唯一真源）：不能用 `!isVisible()` 反推切换——Windows 上
// transparent + focusable:false 的置顶窗 isVisible() 返回值不可靠，会出现
// 「第一次能打开、第二次关不掉」。显隐动作都由这里记录，窗口销毁时同步复位。
let lyricShown = false
// 最近一次歌词快照：关闭即销毁浮窗，重新打开时要回放当前句，
// 否则 DesktopLyricBridge 的文本去重不会重发，新浮窗会停在占位文案上。
let lastLyricPayload: LyricPayload | null = null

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
  /** 手动校准偏移（秒） */
  offset: number
  /** 是否显示译文（浮窗样式无关，仅为与渲染层偏好结构保持一致） */
  showTrans: boolean
}
const LYRIC_DEFAULT_PREFS: LyricPrefs = {
  mode: 'double',
  fontSize: 22,
  cur: '#ffffff',
  dim: '#aab2bd',
  locked: true,
  offset: 0,
  showTrans: true,
}
let lyricPrefs: LyricPrefs = { ...LYRIC_DEFAULT_PREFS }

// 浮窗尺寸下限：与 createLyricWindow 的初始尺寸一致，保证短句外观完全不变，
// 只有「装不下当前这句」时才往外长。
const LYRIC_MIN_W = 560
const LYRIC_MIN_H = 120

function clampInt(v: unknown, lo: number, hi: number): number {
  const n = Math.round(Number(v))
  if (!Number.isFinite(n)) return lo
  return Math.min(Math.max(n, lo), hi)
}

/**
 * 合并渲染层推来的歌词偏好补丁：逐字段校验类型，不符则保留旧值。
 * 与渲染层 useLyricPrefs 的 loadLyricPrefs 是同一套「宁缺毋滥」策略——
 * 偏好最终要落进 CSS 变量与窗口尺寸计算，脏值会直接表现为 NaN 布局或样式失效。
 */
function mergeLyricPrefs(
  prev: LyricPrefs,
  patch: Partial<LyricPrefs> | null | undefined,
): LyricPrefs {
  if (!patch || typeof patch !== 'object') return prev
  const p = patch as Record<string, unknown>
  return {
    mode: p.mode === 'single' || p.mode === 'double' ? p.mode : prev.mode,
    fontSize:
      typeof p.fontSize === 'number' && Number.isFinite(p.fontSize) ? p.fontSize : prev.fontSize,
    cur: typeof p.cur === 'string' ? p.cur : prev.cur,
    dim: typeof p.dim === 'string' ? p.dim : prev.dim,
    locked: typeof p.locked === 'boolean' ? p.locked : prev.locked,
    offset: typeof p.offset === 'number' && Number.isFinite(p.offset) ? p.offset : prev.offset,
    showTrans: typeof p.showTrans === 'boolean' ? p.showTrans : prev.showTrans,
  }
}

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
.row{ /* 只过渡颜色/透明度：换句时的淡变靠它。
   不能写 transition:all —— 那样 font-size 也会进入 280ms 过渡，
   而 fit() 改完字号要立刻量 scrollWidth，量到的会是过渡中的旧值，
   导致「缩字号」永远收敛不到能装下的档位（实测会被这一步坑到仍截断）；
   顺带也避免了歌词在换行时字号自己动起来的怪异观感。 */
  transition:color .28s ease, opacity .28s ease; white-space:nowrap; max-width:100%; overflow:hidden;
  text-overflow:ellipsis; line-height:1.4; }
.row.dim{ color:var(--lk-dim,#ffffff73); font-size:calc(var(--lk-fs,22px) * .72); }
.row.cur{ color:var(--lk-cur,#ffffff); font-size:var(--lk-fs,22px); font-weight:700;
  text-shadow:0 0 10px var(--lk-glow,#8ab4ffd9); }
.row.hint{ color:var(--lk-dim,#ffffff73); font-size:calc(var(--lk-fs,22px) * .64); }
/* 行数控制：单行=只显示当前句；双行=当前句+下一句（上一句隐藏） */
body.single #prev, body.single #next { display: none; }
body.double #prev { display: none; }
/* 暂停态：整窗淡出，与「正在播放」形成对比；只过渡 opacity，不参与 fit() 的尺寸量算 */
.wrap{ transition:opacity .28s ease; }
body.paused .wrap{ opacity:.55; }
</style>
<div class="wrap">
  <div id="prev" class="row dim"></div>
  <div id="cur"  class="row cur"></div>
  <div id="next" class="row dim"></div>
</div>
<script>
  ${initScript}
  var root = document.documentElement;
  var PADX = 34;     // .wrap 左右 padding 16×2 + 边框 1×2，与 CSS 对应
  var MIN_W = 560;   // 与原固定宽度一致：短句的外观完全不变
  var MIN_H = 120;
  var MIN_FS = 12;   // 字号下限：再长的句子也不缩到看不清
  var baseFs = 22;   // 用户设定的字号（fit 可能在此基础上临时缩小）
  var lastKey = '';

  function setFs(px){ root.style.setProperty('--lk-fs', px + 'px'); }
  function $(id){ return document.getElementById(id); }

  /** 当前实际可见且有内容的行（body.single / body.double 会隐藏部分行） */
  function visibleRows(){
    return ['prev','cur','next'].map($).filter(function(el){
      return el && el.offsetParent !== null && (el.textContent || '').length > 0;
    });
  }

  function send(w, h){
    if (window.guaq && window.guaq.lyricResize) window.guaq.lyricResize({ width: w, height: h });
  }

  /**
   * 量出「刚好放下当前歌词」所需的窗口尺寸并上报主进程。
   *
   * 为什么必须这么做：窗口此前固定 560×120，而 .row 是
   * nowrap + overflow:hidden + text-overflow:ellipsis —— 超过约 24 个汉字的
   * 句子直接被省略号吃掉，这正是「歌词过长时桌面歌词显示不全」。
   * 窗口尺寸是 OS 级属性，页面内改 CSS 改不动，只能量好上报。
   *
   * 取宽用 scrollWidth 而不是 clientWidth：.wrap 是 align-items:center 的
   * flex 列，.row 因此是 fit-content —— 短句时 clientWidth 就等于文字宽
   * （不会退回容器宽），长句时 clientWidth 被 max-width:100% 截住而
   * scrollWidth 仍报真实文字宽。两种情形 scrollWidth 都是「文字真实宽度」。
   * （已实测：短句 clientWidth 249 / scrollWidth 249；长句 clientWidth 528
   * 而 scrollWidth 748。）
   */
  function fit(){
    var rows = visibleRows();
    if (!rows.length) { send(MIN_W, MIN_H); return; }
    var avail = ((window.screen && screen.availWidth) || 1280) - 60;
    var maxW = Math.max(MIN_W, avail);
    var fs = baseFs;
    var need = 0;
    // 字宽与字号近似线性：先按比例一步外推，再迭代收敛（最多 6 轮兜底）
    for (var i = 0; i < 6; i++) {
      setFs(fs);
      need = 0;
      for (var j = 0; j < rows.length; j++) {
        if (rows[j].scrollWidth > need) need = rows[j].scrollWidth;
      }
      if (need + PADX <= maxW || fs <= MIN_FS) break;
      fs = Math.max(MIN_FS, fs * (maxW - PADX) / need);
    }
    // 高度：临时把 .wrap 的高度交还给内容再量，避免 flex 把行高压扁导致量不准
    var wrap = document.querySelector('.wrap');
    var kept = wrap.style.height;
    wrap.style.height = 'auto';
    var h = wrap.offsetHeight;
    wrap.style.height = kept;
    send(Math.max(MIN_W, Math.min(maxW, Math.ceil(need) + PADX)), Math.max(MIN_H, h));
  }

  /** 文本或字号没变就不重量：render 每次换行都会调，避免无谓的强制重排 */
  function fitIfChanged(){
    var key = visibleRows().map(function(el){ return el.textContent; }).join('\u0000') + '|' + baseFs;
    if (key === lastKey) return;
    lastKey = key;
    fit();
  }

  // 应用样式偏好：字号/颜色/单行/锁定拖动
  function applyPref(prefs){
    if(!prefs) return;
    baseFs = prefs.fontSize || 22;
    setFs(baseFs);
    root.style.setProperty('--lk-cur', prefs.cur || '#ffffff');
    root.style.setProperty('--lk-dim', prefs.dim || 'rgba(255,255,255,.72)');
    root.style.setProperty('--lk-glow', (prefs.cur || '#ffffff') + '80');
    document.body.classList.toggle('single', prefs.mode === 'single');
    document.body.classList.toggle('double', prefs.mode !== 'single');
    document.body.classList.toggle('draggable', !!prefs.locked === false);
    // 单/双行切换与字号变化都会改变所需宽高，必须重新量一次
    lastKey = '';
    fitIfChanged();
  }
  function render(d){
    d = d || {};
    fill('prev', d.prev || '');
    fill('cur', d.line || '', 'cur', d.playing ? '…' : '桌面歌词');
    fill('next', d.next || '');
    // 播放态落到 body class：暂停时降低整窗亮度（见 CSS body.paused），
    // 让「已暂停」在视觉上可辨，而不只是占位文案从「…」变回「桌面歌词」。
    document.body.classList.toggle('paused', !d.playing);
    fitIfChanged();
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
  // isDestroyed() 必须先于 .webContents 访问：对已销毁的 BrowserWindow 取
  // webContents 会直接抛错，原来的顺序在窗口已关时反而会崩。
  if (!lyricWindow || lyricWindow.isDestroyed() || !lyricWindow.webContents) return
  lyricWindow.webContents.send('lyric:prefs', { ...lyricPrefs })
}

// 歌词由主窗按行下发（上一/当前/下一），浮窗直接展示这三行。
function createLyricWindow(): void {
  // 上一次 close 后引用可能尚未被 closed 回调清掉；先判销毁，避免直接 return 出空窗
  if (lyricWindow && lyricWindow.isDestroyed()) lyricWindow = null
  if (lyricWindow) return
  const win = new BrowserWindow({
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
  lyricWindow = win
  win.setAlwaysOnTop(true, 'screen-saver')
  // 默认锁定穿透（可选拖动态由预置/设置决定）
  win.setIgnoreMouseEvents(lyricPrefs.locked, { forward: true })
  // 横条落在主屏底部居中，避免与主界面重叠
  const { width: screenW, height: screenH } = screen.getPrimaryDisplay().workAreaSize
  const [w, h] = win.getSize()
  win.setPosition(Math.round((screenW - w) / 2), screenH - h - 40)

  const url = 'data:text/html;charset=utf-8,' + encodeURIComponent(lyricHtml(lyricPrefs))
  void win.loadURL(url)

  win.webContents.on('did-finish-load', () => {
    if (lyricWindow !== win) return
    sendLyricPrefs()
    sendLyricData()
  })

  // 身份判定：旧窗 destroy 的 closed 若晚于新窗创建才到，不能把新窗引用清掉
  win.on('closed', () => {
    if (lyricWindow === win) {
      lyricWindow = null
      lyricShown = false
      notifyMainVisible()
    }
  })
}

/** 浮窗此刻是否可见（以显式状态为准，不用 isVisible() 反推，原因见 lyricShown 注释） */
export function isLyricVisible(): boolean {
  return lyricShown && !!lyricWindow && !lyricWindow.isDestroyed()
}

/** 把可见性推给主窗渲染层：L / Ctrl+Shift+L / 播放页按钮切换后都能同步设置页 */
function notifyMainVisible(): void {
  const w = getMainWindow()
  if (!w || w.isDestroyed() || !w.webContents) return
  w.webContents.send('lyric:visible', isLyricVisible())
}

/** 显式显示/隐藏浮窗（不存在时按需创建）。 */
export function setLyricVisible(open: boolean): void {
  if (open) {
    lyricShown = true
    if (!lyricWindow || lyricWindow.isDestroyed()) createLyricWindow()
    else lyricWindow.showInactive()
  } else {
    lyricShown = false
    // 关闭直接销毁浮窗：不依赖 hide()/isVisible()，彻底堵住「只能开不能关」；
    // 样式偏好仍在 lyricPrefs 里、当前句在 lastLyricPayload 里，下次打开即刻恢复。
    if (lyricWindow && !lyricWindow.isDestroyed()) lyricWindow.destroy()
  }
  notifyMainVisible()
}

/** 最近一次歌词快照（上一句/当前句/下一句 + 播放态） */
function sendLyricData(): void {
  if (!lyricWindow || lyricWindow.isDestroyed() || !lyricWindow.webContents) return
  if (!lyricShown || !lastLyricPayload) return
  lyricWindow.webContents.send('lyric:data', lastLyricPayload)
}

/** 桌面歌词载荷：上一句/当前句/下一句，由主窗渲染进程算好下推 */
interface LyricPayload {
  prev?: string
  line?: string
  next?: string
  playing: boolean
}

// 显示/隐藏浮窗；不存在则先创建。切换看显式状态，不看 isVisible()
function toggleLyric(): void {
  setLyricVisible(!lyricShown)
}

/** 关闭浮窗（主窗关闭时调用，避免只剩置顶浮窗导致 window-all-closed 不触发） */
export function closeLyricWindow(): void {
  lyricShown = false
  if (lyricWindow && !lyricWindow.isDestroyed()) lyricWindow.destroy()
  lyricWindow = null
}

/** 注册桌面歌词相关的全局热键与退出清理 */
export function registerLyricShortcuts(): void {
  // 全局热键：Ctrl/Cmd+Shift+L 快速开关桌面歌词（不依赖主窗焦点）
  globalShortcut.register('CommandOrControl+Shift+L', () => toggleLyric())
  process.on('will-quit', () => globalShortcut.unregisterAll())
}

// 桌面歌词开关（供渲染层按钮 / 主窗体内部快捷键调用）
ipcMain.on('lyric:toggle', () => toggleLyric())

// 设置页开关：读取/显式设置浮窗可见性。用 invoke 返回真实可见状态，
// 避免创建失败时前端开关显示「已开启」。
ipcMain.handle('lyric:get-visible', () => isLyricVisible())
ipcMain.handle('lyric:set-visible', (_e, open: unknown) => {
  if (typeof open === 'boolean') setLyricVisible(open)
  return isLyricVisible()
})

// 主窗按行（上一/当前/下一）下发当前歌词快照给浮窗
ipcMain.on('lyric:set', (_e, payload: Partial<LyricPayload>) => {
  // 先记快照（含未显示时的推送），浮窗重建后由 sendLyricData() 回放
  lastLyricPayload = {
    prev: payload.prev,
    line: payload.line,
    next: payload.next,
    playing: !!payload.playing,
  }
  // 同 sendLyricPrefs：先判 isDestroyed() 再碰 webContents
  if (!lyricWindow || lyricWindow.isDestroyed() || !lyricWindow.webContents) return
  if (!lyricShown) return
  lyricWindow.webContents.send('lyric:data', lastLyricPayload)
})

// 主窗渲染层（右键按钮弹出的设置）推来歌词偏好：改颜色/字号/单双行/锁定。
// 锁定状态直接影响鼠标穿透（解锁后可拖动移动），并同步推给浮窗热更样式。
ipcMain.on('lyric:prefs', (_e, prefs: Partial<LyricPrefs>) => {
  // 逐字段校验后再合并：IPC 入参来自渲染层，可能带脏值（旧版本、被篡改、字段缺失）。
  // 无脑 spread 会让 `fontSize: "22"` 之类的值一路进到浮窗 CSS 变量与尺寸计算，
  // 产生 NaN 布局；且 locked 若变成非布尔真值会误改鼠标穿透。故类型不符一律保留旧值。
  lyricPrefs = mergeLyricPrefs(lyricPrefs, prefs)
  if (lyricWindow && !lyricWindow.isDestroyed()) {
    lyricWindow.setIgnoreMouseEvents(lyricPrefs.locked, { forward: true })
  }
  sendLyricPrefs()
})

// 浮窗自适应尺寸：浮窗页面量好「放下当前歌词所需的宽高」后上报。
//
// 为什么由页面来量、主进程只负责夹范围：只有渲染层知道当前这句有多宽
// （字号、字重、标点、中英混排都影响），主进程无从预知；而窗口尺寸是 OS 级
// 属性，页面内改不动。分工就是「页面量、主进程落地」。
ipcMain.on('lyric:resize', (_e, size: { width?: number; height?: number }) => {
  if (!lyricWindow || lyricWindow.isDestroyed()) return
  const { width: areaW, height: areaH } = screen.getPrimaryDisplay().workAreaSize
  const w = clampInt(size?.width, LYRIC_MIN_W, Math.max(LYRIC_MIN_W, areaW - 40))
  const h = clampInt(size?.height, LYRIC_MIN_H, Math.max(LYRIC_MIN_H, areaH - 40))
  const b = lyricWindow.getBounds()
  // 变化不足 2px 直接忽略：换句时宽度会频繁小幅抖动，每次都 setBounds
  // 会让窗口边缘持续抖，且白白触发一轮 OS 层重排。
  if (Math.abs(b.width - w) < 2 && Math.abs(b.height - h) < 2) return
  // 保持「中心横坐标 + 下边缘」不变：横条在底部居中，于是向两侧对称伸缩、
  // 向上长高，视觉上不会左右乱跳。用户若拖动过位置，末尾再夹一次到工作区内，
  // 避免变宽后被挤出屏幕。
  const x = Math.round(b.x + b.width / 2 - w / 2)
  const y = Math.round(b.y + b.height - h)
  lyricWindow.setBounds({
    x: Math.min(Math.max(0, x), Math.max(0, areaW - w)),
    y: Math.min(Math.max(0, y), Math.max(0, areaH - h)),
    width: w,
    height: h,
  })
})
