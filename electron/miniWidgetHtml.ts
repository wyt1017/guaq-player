// 任务栏快捷播控 · 小窗与阴影窗页面（主进程内联 HTML）
//
// 为什么不走 dist 页面：小窗是一块「不会抢焦点的遥控屏」，只需要播控与一行歌词，
// 加载整个 React 应用纯属浪费（且会把主窗的取色/频谱等重逻辑也带起来）。
//
// 与汽水的两处必要差异（不是偷懒，是平台约束）：
//   1. 汽水用 `light-dark()` + `color-scheme` 做深浅色。Electron 33 是 Chromium 130，
//      `light-dark()` 要 123+ 才有、但容器查询单位与 :has 行为在 130 上更稳，
//      这里统一用 `body[data-theme]` 显式切变量，避免依赖较新 CSS 特性。
//   2. 汽水的 hover 来自原生 helper，本项目同样由主进程轮询光标后下发 data-hover，
//      **不用 CSS :hover**——WS_EX_NOACTIVATE + transparent 的窗口 :hover 判定不可靠。

/** 小窗页面。占位文案与图标风格对齐汽水 rendererTaskbarWidget */
export function miniHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<style>
  * { box-sizing:border-box; -webkit-user-select:none; user-select:none; }
  html,body { margin:0; width:100%; height:100%; background:var(--surface); overflow:hidden; }
  :root {
    /* 不透明窗口底色：本机透明窗口的合成不可靠（会画成一条略深于任务栏的暗条），
       所以整个窗口用不透明底色，页面再在这个底色上叠卡片。 */
    --surface: #1c1e24;
    --fg: rgba(255,255,255,.7);
    --fg-strong: #fff;
    --muted: rgba(255,255,255,.5);
    --played: rgba(255,255,255,.9);
    --title: rgba(255,255,255,.5);
    --hover-border: rgba(255,255,255,.30);
    --hover-bg: rgba(255,255,255,.18);
    /* 深色任务栏上的常驻卡片底：用「提亮」而不是压暗，否则和任务栏同色等于隐身 */
    --card-bg: rgba(255,255,255,.14);
    --card-border: rgba(255,255,255,.20);
    --free-border: rgba(255,255,255,.12);
    --free-bg: rgba(0,0,0,.7);
    --btn-bg: rgba(255,255,255,.07);
    --btn-bg-hover: rgba(255,255,255,.12);
    --cover-bg: rgba(255,255,255,.1);
    --cover-fg: rgba(255,255,255,.2);
    --handle: rgba(255,255,255,.12);
    --handle-active: rgba(255,255,255,.5);
    --close: rgba(255,255,255,.2);
    --close-hover: #fff;
  }
  body[data-theme="light"] {
    --surface: #f3f3f3;
    --fg: rgba(0,0,0,.7);
    --fg-strong: #000;
    --muted: rgba(0,0,0,.5);
    --played: rgba(0,0,0,.9);
    --title: rgba(0,0,0,.5);
    --hover-border: rgba(0,0,0,.30);
    --hover-bg: rgba(0,0,0,.12);
    --card-bg: rgba(0,0,0,.08);
    --card-border: rgba(0,0,0,.14);
    --free-border: rgba(0,0,0,.08);
    --free-bg: rgba(255,255,255,.9);
    --btn-bg: rgba(0,0,0,.07);
    --btn-bg-hover: rgba(0,0,0,.12);
    --cover-bg: rgba(0,0,0,.08);
    --cover-fg: rgba(0,0,0,.18);
    --handle: rgba(0,0,0,.12);
    --handle-active: rgba(0,0,0,.5);
    --close: rgba(0,0,0,.2);
    --close-hover: rgba(0,0,0,.5);
  }
  body {
    font-family:"Microsoft YaHei UI", "Segoe UI", system-ui, -apple-system, sans-serif;
    color:var(--fg);
  }
  .wrapper { width:100%; height:100%; display:flex; container-type:inline-size; }
  .container {
    position:relative; width:100%; height:100%;
    padding-left:22px; padding-right:12px;
    display:flex; align-items:center;
    border-radius:8px; border:.5px solid var(--card-border);
    /*
     * 非悬停也要有底色。汽水原版是「无底色、只有 hover 才浮出浅色」，
     * 但那是在自家任务栏上、用户知道那块位置有东西；挪到本应用后实测
     * 用户第一反应是「没有任务栏快捷播控」——透明窗口 + 半透明白字
     * 在深色任务栏上几乎是隐形的。所以常驻一层极淡卡片底色，
     * hover 时再加深，既能被看见又不改变「贴着任务栏」的观感。
     */
    background-color:var(--card-bg);
    transition:border-color .1s ease-out, background-color .1s ease-out;
  }
  /* 悬停由主进程下发（原生光标判定），不用 :hover */
  body[data-hover] .container {
    border-color:var(--hover-border); background-color:var(--hover-bg);
  }
  body[data-widget-state="free"] .container {
    border-color:var(--free-border); background-color:var(--free-bg);
  }
  .drag-handler-wrapper {
    position:absolute; top:0; bottom:0; left:0; width:22px;
    display:flex; align-items:center; justify-content:center;
    opacity:0; transition:opacity .1s ease-out;
    /*
     * 刻意**不**声明系统拖拽区（app-region 相关属性）。
     * 汽水设了，因为它靠原生 helper 的 onDragStart/Move/End 拿拖拽事件，
     * 系统拖拽只是附带效果；而本项目拖拽由主进程轮询光标自己 setPosition，
     * 若再叠一层系统拖拽循环，两边会抢同一个窗口，表现为拖动时抖动/回弹。
     */
  }
  body[data-hover] .drag-handler-wrapper,
  body[data-widget-state="free"] .drag-handler-wrapper { opacity:1; }
  .drag-handler {
    width:2px; height:16px; border-radius:9999px; background:var(--handle);
    transition:background .1s ease-out;
  }
  body[data-in-drag-region] .drag-handler { background:var(--handle-active); }
  .cover-wrapper { display:flex; align-items:center; justify-content:center; flex:0 0 auto; }
  .cover {
    position:relative; width:28px; height:28px; border-radius:4px; overflow:hidden;
    background:var(--cover-bg); cursor:pointer;
  }
  .cover img { position:absolute; inset:0; width:100%; height:100%; object-fit:cover; display:block;
    opacity:0; transition:opacity .1s ease-out; }
  .cover img.visible { opacity:1; }
  .cover-placeholder {
    position:absolute; inset:0; display:flex; align-items:center; justify-content:center;
    color:var(--cover-fg);
  }
  .cover-mask {
    position:absolute; inset:0; background:rgba(0,0,0,.5); opacity:0;
    transition:opacity .12s ease-out; display:flex; align-items:center; justify-content:center; color:#fff;
  }
  .cover:hover .cover-mask { opacity:1; }
  .main-wrapper { position:relative; display:flex; margin-left:10px; align-items:center; }
  /*
   * 汽水的双档容器查询（SCSS 嵌套展开后的真实语义，别照字面多写一层）：
   *   所有档位：<248px 隐藏信息区与播控按钮
   *   宽版(2)：**额外** <388px 也隐藏（即 <388 就隐藏，不是「248~388 显示」）
   */
  @container (width < 248px) { .main-wrapper { display:none; } }
  @container (width < 388px) { body[data-variant="2"] .main-wrapper { display:none; } }
  .info-wrapper {
    display:flex; flex-direction:column; justify-content:space-between;
    max-height:32px; width:128px; transition:opacity .1s ease-out;
  }
  /* 窄版(1)悬停时信息淡出，让播控按钮覆盖上来 */
  body[data-variant="1"][data-hover] .info-wrapper { opacity:0; pointer-events:none; }
  .title-wrapper { display:flex; align-items:center; gap:4px; }
  .title {
    min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;
    font-size:10px; font-weight:500; line-height:14px; color:var(--title);
  }
  .lyric-wrapper { overflow:hidden; font-size:11px; font-weight:600; line-height:15px; height:15px; }
  .lyric-viewport { width:100%; overflow:hidden; }
  .lyric-track { position:relative; width:fit-content; min-width:100%; height:15px; }
  .lyric { white-space:nowrap; height:15px; }
  .lyric--base { color:var(--muted); }
  .lyric--played {
    position:absolute; inset:0 auto 0 0; overflow:hidden; color:var(--played);
    pointer-events:none; width:0;
  }
  .action-wrapper { display:flex; align-items:center; gap:10px; transition:opacity .1s ease-out; }
  body[data-variant="1"] .action-wrapper {
    position:absolute; inset:0; pointer-events:none; opacity:0;
  }
  body[data-variant="1"][data-hover] .action-wrapper { opacity:1; pointer-events:auto; }
  body[data-variant="2"] .action-wrapper { margin-left:12px; }
  button {
    appearance:none; border:none; background:transparent; padding:0;
    height:32px; width:32px; display:flex; align-items:center; justify-content:center;
    color:var(--fg); cursor:pointer;
    transition:color .12s ease-out, background .12s ease-out;
  }
  button:hover { color:var(--fg-strong); }
  button:disabled { opacity:.35; cursor:default; }
  button.playback { width:48px; border-radius:9999px; background:var(--btn-bg); }
  button.playback:hover { background:var(--btn-bg-hover); }
  .collect-button { position:relative; }
  .collect-button .icon { position:absolute; opacity:0; }
  .collect-button .icon.show { opacity:1; }
  .collect-button .icon.solid { color:#e0214f; }
  .collect-button .icon.solid:hover { color:#e0214f; }
  .collect-button .icon.heart-in { animation:heart-in .3s cubic-bezier(.65,0,.35,1) forwards; }
  .collect-button .icon.heart-out { animation:heart-out .3s cubic-bezier(.65,0,.35,1) forwards; }
  @keyframes heart-in { 0% { opacity:0; transform:scale(.5); } 100% { opacity:1; transform:scale(1); } }
  @keyframes heart-out { 0% { opacity:1; transform:scale(1); } 100% { opacity:0; transform:scale(.5); } }
  .side-wrapper { display:flex; align-items:center; justify-content:center; padding-left:12px; flex:0 0 auto; }
  .close-wrapper {
    position:absolute; top:4px; right:4px; display:flex; color:var(--close);
    opacity:0; transition:opacity .1s ease-out, color .12s ease-out; cursor:pointer;
  }
  body[data-hover] .close-wrapper { opacity:1; }
  .close-wrapper:hover { color:var(--close-hover); }
  svg { display:block; }
</style>
<body data-variant="2">
<div class="wrapper" id="wrapper">
  <div class="container">
    <div class="drag-handler-wrapper" id="dragHandle">
      <div class="drag-handler"></div>
    </div>
    <div class="cover-wrapper">
      <div class="cover" id="cover" title="打开主界面">
        <div class="cover-placeholder">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><path d="M9 18a3 3 0 1 1-2-2.83V6l11-2v10a3 3 0 1 1-2-2.83V7.6L9 9z"/></svg>
        </div>
        <img id="coverImg" alt="">
        <div class="cover-mask">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5"/></svg>
        </div>
      </div>
    </div>
    <div class="main-wrapper">
      <div class="info-wrapper">
        <div class="title-wrapper"><div class="title" id="title">GUAQ</div></div>
        <div class="lyric-wrapper">
          <div class="lyric-viewport" id="lyricViewport">
            <div class="lyric-track">
              <div class="lyric lyric--base" id="lyricBase">随时随地 懂你想听</div>
              <div class="lyric lyric--played" id="lyricPlayed">随时随地 懂你想听</div>
            </div>
          </div>
        </div>
      </div>
      <div class="action-wrapper">
        <button id="prev" title="上一首" aria-label="上一首"></button>
        <button id="play" class="playback" title="播放 / 暂停" aria-label="播放 / 暂停"></button>
        <button id="next" title="下一首" aria-label="下一首"></button>
      </div>
    </div>
    <div class="side-wrapper">
      <button id="like" class="collect-button" title="收藏" aria-label="收藏"></button>
    </div>
    <div class="close-wrapper" id="close" title="关闭快捷播控" aria-label="关闭快捷播控"></div>
  </div>
</div>
<script>
  var $ = function (id) { return document.getElementById(id) };

  var ICON_PLAY = '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.4v13.2a1 1 0 0 0 1.53.85l10.1-6.6a1 1 0 0 0 0-1.7L9.53 4.55A1 1 0 0 0 8 5.4z"/></svg>';
  var ICON_PAUSE = '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><rect x="7" y="5" width="3.6" height="14" rx="1.2"/><rect x="13.4" y="5" width="3.6" height="14" rx="1.2"/></svg>';
  var ICON_PREV = '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M7 5a1 1 0 0 1 2 0v4.9l8.4-5.2A1 1 0 0 1 19 5.6v12.8a1 1 0 0 1-1.6.8L9 14.1V19a1 1 0 0 1-2 0z"/></svg>';
  var ICON_NEXT = '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M17 5a1 1 0 0 0-2 0v4.9L6.6 4.6A1 1 0 0 0 5 5.6v12.8a1 1 0 0 0 1.6.8L15 14.1V19a1 1 0 0 0 2 0z"/></svg>';
  var ICON_HEART = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M12 20.2S4.6 15.6 3 11.2C1.6 7.5 3.7 4.2 7 4.2c2 0 3.4 1.1 5 3 1.6-1.9 3-3 5-3 3.3 0 5.4 3.3 4 7-1.6 4.4-9 9-9 9z"/></svg>';
  var ICON_HEART_ON = '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"><path d="M12 20.2S4.6 15.6 3 11.2C1.6 7.5 3.7 4.2 7 4.2c2 0 3.4 1.1 5 3 1.6-1.9 3-3 5-3 3.3 0 5.4 3.3 4 7-1.6 4.4-9 9-9 9z"/></svg>';
  var ICON_CLOSE = '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>';

  $('prev').innerHTML = ICON_PREV;
  $('next').innerHTML = ICON_NEXT;
  $('close').innerHTML = ICON_CLOSE;
  $('like').innerHTML =
    '<span class="icon solid" id="heartSolid">' + ICON_HEART_ON + '</span>' +
    '<span class="icon outline show" id="heartOutline">' + ICON_HEART + '</span>';

  // ── 状态 ────────────────────────────────────────────────────────
  var state = { title:'', artist:'', cover:'', liked:false, playing:false };
  // 歌词行（秒）与播放时钟锚点：小窗自己插值，不靠主窗高频推歌词文本
  var lines = [];
  var clock = { playing:false, loading:false, offset:0 };
  var currentKey = '';
  // LRC 分支下汽水 scrollAnchorX 恒为 0，滚动位置因此恒为 0。
  // 这里保留渲染/目标两个量与 lerp 通道，是为了让「复位」这件事仍走同一条路径，
  // 将来若接入字级歌词，只需换掉 targetScrollLeft 的来源，不必改渲染循环。
  var renderedScrollLeft = 0, targetScrollLeft = 0;
  var SCROLL_LERP_SPEED = 5;

  function setIcon(el, html) { if (el.innerHTML !== html) el.innerHTML = html; }

  function applyVariant(v) {
    document.body.setAttribute('data-variant', v === 1 ? '1' : '2');
  }

  function renderMeta() {
    var has = !!state.title;
    $('title').textContent = has
      ? (state.artist ? state.title + '-' + state.artist : state.title)
      : 'GUAQ';
    var img = $('coverImg');
    if (state.cover) {
      if (img.getAttribute('src') !== state.cover) img.src = state.cover;
      img.classList.add('visible');
    } else {
      img.removeAttribute('src');
      img.classList.remove('visible');
    }
    setIcon($('play'), state.playing ? ICON_PAUSE : ICON_PLAY);
    // 无歌时按钮仍可点（汽水不禁用：点播放会起播默认队列），只把收藏置灰更没必要，
    // 这里保持与汽水一致——全部可点，主窗侧自行判空。
    syncHeart(!!state.liked, false);
  }

  // ── 收藏动画（汽水 useCollectToggleIconAnimation：300ms heart-in/out）──
  var heartTimer = 0, heartSeq = 0;
  function paintHeart(collected, solidAnim, outlineAnim) {
    var solid = $('heartSolid'), outline = $('heartOutline');
    solid.className = 'icon solid' + (collected ? ' show' : '') + (solidAnim ? ' ' + solidAnim : '');
    outline.className = 'icon outline' + (!collected ? ' show' : '') + (outlineAnim ? ' ' + outlineAnim : '');
  }
  function syncHeart(collected, animate) {
    heartSeq += 1;
    if (heartTimer) { clearTimeout(heartTimer); heartTimer = 0; }
    if (!animate) { paintHeart(collected, '', ''); return; }
    var seq = heartSeq;
    if (collected) paintHeart(true, 'heart-in', 'heart-out');
    else paintHeart(false, 'heart-out', 'heart-in');
    heartTimer = setTimeout(function () {
      if (seq !== heartSeq) return;
      heartTimer = 0;
      paintHeart(!!state.liked, '', '');
    }, 300);
  }

  // ── 歌词：行判定 + 播放时钟插值 ────────────────────────────────
  // 本项目歌词是行级 LRC（无逐字数据），对应汽水 useWidgetLyric 的 isLRC 分支。
  //
  // 插值口径完全照 useInterpolatedProgressSeconds：维护一个**累加值** baseSeconds，
  // rAF 里按 delta 累加；收到新锚点时若「比当前值小且差不到 0.5 秒」就忽略
  // （汽水源注释：修复一个奇怪的延迟问题——上游偶尔回吐一个略旧的位置，
  // 直接采纳会让歌词往回抖一下）。暂停/loading 期间不累加，位置定格。
  var baseSeconds = 0;
  function progressSeconds() { return baseSeconds + clock.offset; }
  function advanceProgress(dt) {
    if (clock.playing && !clock.loading && baseSeconds !== 0) baseSeconds += dt;
  }
  function acceptAnchor(p) {
    if (p < baseSeconds && baseSeconds - p < 0.5) return;
    baseSeconds = p;
  }

  function fallbackText() {
    if (!state.title) return '随时随地 懂你想听';
    if (!lines.length) return '暂无歌词，请欣赏';
    return '';
  }

  // 汽水 findDisplayLine：进度未到首行则显示首行；否则取 start<=t<下一行 start
  // 行时长 = 下一行 start - 本行 start；末行按汽水 LRC 解析的默认值补 10 秒
  function lineEnd(i) {
    return lines[i + 1] ? lines[i + 1].time : lines[i].time + 10;
  }
  function displayLine(t) {
    if (!lines.length) return null;
    if (t <= lines[0].time) return { line: lines[0], index: 0 };
    for (var i = 0; i < lines.length; i++) {
      if (t >= lines[i].time && t < lineEnd(i)) return { line: lines[i], index: i };
    }
    return { line: lines[lines.length - 1], index: lines.length - 1 };
  }

  function renderLyric() {
    var t = progressSeconds();
    var hit = displayLine(t);
    var text = hit ? hit.line.text : fallbackText();
    var key = hit ? (hit.line.time + '-' + text) : ('fallback-' + text);
    if (key !== currentKey) {
      currentKey = key;
      $('lyricBase').textContent = text;
      $('lyricPlayed').textContent = text;
      // 换行即复位滚动（汽水 watch(currentLineKey)）
      renderedScrollLeft = 0;
      targetScrollLeft = 0;
      $('lyricViewport').scrollLeft = 0;
    }
    /*
     * 汽水 useWidgetLyric 的 LRC 分支（本项目只有行级歌词，走的就是这一支）：
     *   playedWidth  = 进度还没到本行 start → 0，否则整行宽度
     *   scrollAnchorX = **恒为 0**
     * 也就是说：整行点亮，且**不做横向滚动**（maxScroll 存在也不滚，长句直接截断）。
     * 逐字推进 + 滚动是 KRC 分支独有的，GUAQ 没有字级时间戳，不能凭空造。
     */
    var started = !!hit && t > hit.line.time;
    $('lyricPlayed').style.width = started ? '100%' : '0';
    targetScrollLeft = 0;
  }

  var lastFrame = Date.now();
  function tick() {
    var now = Date.now();
    var dt = (now - lastFrame) / 1000;
    lastFrame = now;
    advanceProgress(dt);
    renderLyric();
    var viewport = $('lyricViewport');
    var diff = targetScrollLeft - renderedScrollLeft;
    if (Math.abs(diff) < 0.5) {
      renderedScrollLeft = targetScrollLeft;
    } else {
      // 指数趋近（汽水 1-exp(-speed*dt)），帧率无关
      renderedScrollLeft += diff * (1 - Math.exp(-SCROLL_LERP_SPEED * dt));
    }
    viewport.scrollLeft = renderedScrollLeft;
    requestAnimationFrame(tick);
  }

  // ── 主进程下发 ──────────────────────────────────────────────────
  window.guaq.mini.onUpdate(function (d) {
    if (!d) return;
    var wasLiked = !!state.liked;
    var hadSong = !!state.title;
    state = d;
    renderMeta();
    // 同一首歌的收藏态翻转才播动画；切歌只做静态同步
    syncHeart(!!state.liked, hadSong && wasLiked !== !!state.liked);
  });
  window.guaq.mini.onLyrics(function (d) {
    lines = (d && d.lines) || [];
    currentKey = '';
    renderLyric();
  });
  window.guaq.mini.onClock(function (d) {
    if (!d) return;
    clock.playing = !!d.playing;
    clock.loading = !!d.loading;
    clock.offset = d.offset || 0;
    acceptAnchor(d.position || 0);
  });
  window.guaq.mini.onMode(function (m) {
    document.body.setAttribute('data-widget-state', m === 'free' ? 'free' : 'docked');
  });
  window.guaq.mini.onTheme(function (t) {
    document.body.setAttribute('data-theme', t === 'light' ? 'light' : 'dark');
  });
  window.guaq.mini.onHover(function (d) {
    if (!d) return;
    if (d.hover) document.body.setAttribute('data-hover', '');
    else document.body.removeAttribute('data-hover');
    if (d.inDragRegion) document.body.setAttribute('data-in-drag-region', '');
    else document.body.removeAttribute('data-in-drag-region');
  });
  window.guaq.mini.onVariant(applyVariant);

  $('cover').addEventListener('click', function () { window.guaq.mini.openMain(); });
  $('close').addEventListener('click', function () { window.guaq.mini.close(); });

  function bindCommand(id, cmd) {
    $(id).addEventListener('click', function (e) {
      e.stopPropagation();
      window.guaq.mini.command(cmd);
    });
  }
  bindCommand('prev', 'prev');
  bindCommand('play', 'toggle');
  bindCommand('next', 'next');
  bindCommand('like', 'like');

  $('coverImg').addEventListener('error', function () { this.classList.remove('visible'); });

  applyVariant(2);
  renderMeta();
  renderLyric();
  requestAnimationFrame(tick);
</script>
</body>`
}

/** 停靠位虚线预览窗（汽水 taskbarWidgetShadow：SVG 虚线描边 + 两档文案） */
export function previewHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<style>
  html,body { margin:0; width:100%; height:100%; background:#1c1e24; overflow:hidden; }
  body[data-theme="light"] { background:#f3f3f3; }
  body { font-family:"Microsoft YaHei UI", "Segoe UI", system-ui, sans-serif; }
  .indicator {
    position:relative; width:100%; height:100%; border-radius:8px; overflow:hidden;
    display:flex; align-items:center; justify-content:center;
    font-size:10px; font-weight:500; color:rgba(255,255,255,.5);
    transition:background .1s ease-out;
  }
  body[data-theme="light"] .indicator { color:rgba(0,0,0,.7); }
  .indicator[data-stage="confirm"] { background:rgba(255,255,255,.04); }
  body[data-theme="light"] .indicator[data-stage="confirm"] { background:rgba(0,0,0,.06); }
  .outline { position:absolute; inset:0; display:block; width:100%; height:100%;
    pointer-events:none; color:rgba(255,255,255,.3); }
  body[data-theme="light"] .outline { color:rgba(0,0,0,.3); }
</style>
<div class="indicator" id="indicator">
  <svg class="outline" id="outline" aria-hidden="true">
    <rect id="outlineRect" fill="none" stroke="currentColor" stroke-width="1" stroke-dasharray="4 4"></rect>
  </svg>
  <span id="text">将播控移动到此处</span>
</div>
<script>
  var CORNER = 8, STROKE = 1;
  // 按实际尺寸重画圆角虚线框（汽水用 ResizeObserver + viewBox，这里等价实现）
  function paint() {
    var el = document.getElementById('indicator');
    var w = el.clientWidth, h = el.clientHeight;
    var svg = document.getElementById('outline');
    var rect = document.getElementById('outlineRect');
    if (w <= 0 || h <= 0) { svg.setAttribute('viewBox', '0 0 0 0'); return; }
    var inset = STROKE / 2;
    svg.setAttribute('viewBox', '0 0 ' + w + ' ' + h);
    svg.setAttribute('width', String(w));
    svg.setAttribute('height', String(h));
    rect.setAttribute('x', String(inset));
    rect.setAttribute('y', String(inset));
    rect.setAttribute('width', String(Math.max(w - STROKE, 0)));
    rect.setAttribute('height', String(Math.max(h - STROKE, 0)));
    rect.setAttribute('rx', String(Math.max(CORNER - inset, 0)));
    rect.setAttribute('ry', String(Math.max(CORNER - inset, 0)));
  }
  window.__setPreview = function (text, confirm) {
    document.getElementById('text').textContent = text;
    document.getElementById('indicator').setAttribute('data-stage', confirm ? 'confirm' : 'preview');
  };
  window.__setTheme = function (theme) {
    document.body.setAttribute('data-theme', theme === 'light' ? 'light' : 'dark');
  };
  window.addEventListener('resize', paint);
  paint();
</script>`
}
