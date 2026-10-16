// 一次性验证：歌词主题（glass/focus/flow）× 背景模式（blob/cover/wave）的渲染检查。
// 用法：node scripts/devtools/verify-appearance.mjs
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchElectron, waitForCdp } from '../lib/electron-launch.mjs'

const PORT = 9222
const APP_DIR = process.cwd()
const OUT = join(APP_DIR, '.electron-data')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let child = null
const alive = await waitForCdp(`http://127.0.0.1:${PORT}/json/version`, 1).then(
  () => true,
  () => false,
)
if (!alive) ({ child } = await launchElectron({ port: PORT, cwd: APP_DIR }))

const list = await waitForCdp(`http://127.0.0.1:${PORT}/json/list`)
const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
if (!page) throw new Error('没有可 attach 的 page target')

const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((res, rej) => {
  ws.onopen = res
  ws.onerror = () => rej(new Error('ws 连接失败'))
})
let id = 0
const pending = new Map()
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data)
  if (m.id && pending.has(m.id)) {
    const { res, rej } = pending.get(m.id)
    pending.delete(m.id)
    m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result)
  }
}
function send(method, params = {}) {
  const mid = ++id
  return new Promise((res, rej) => {
    pending.set(mid, { res, rej })
    ws.send(JSON.stringify({ id: mid, method, params }))
  })
}
for (const d of ['Runtime', 'Page']) await send(`${d}.enable`)
await sleep(2500)

async function evaluate(expr) {
  const r = await send('Runtime.evaluate', {
    expression: expr,
    returnByValue: true,
    awaitPromise: true,
  })
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails))
  return r.result.value
}
async function waitFor(expr, timeout = 45000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    const v = await evaluate(expr)
    if (v) return v
    await sleep(400)
  }
  return false
}
async function shot(name) {
  const r = await send('Page.captureScreenshot', { format: 'png' })
  writeFileSync(join(OUT, name), Buffer.from(r.data, 'base64'))
  console.log('→', name)
}

// 准备：搜一首歌并播放，让歌词与封面都有内容
console.log('=== 准备：搜索并播放 ===')
await evaluate(`(() => {
  const b = [...document.querySelectorAll('.titlebar-tabs .tab')].find(x => x.textContent.includes('搜索'));
  if (b) b.click(); return !!b;
})()`)
await sleep(600)
await evaluate(`(() => {
  const inp = document.querySelector('.search-input');
  const s = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  s.call(inp, 'Shape of You');
  inp.dispatchEvent(new Event('input', { bubbles: true }));
  inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  return true;
})()`)
await waitFor(`document.querySelectorAll('.search-row').length || 0`, 45000)
await evaluate(`(() => {
  const btn = document.querySelector('.search-row .icon-btn.solid');
  if (btn) btn.click(); return !!btn;
})()`)
await evaluate(`(() => {
  const b = [...document.querySelectorAll('.titlebar-tabs .tab')].find(x => x.textContent.includes('正在播放'));
  if (b) b.click(); return !!b;
})()`)
const lines = await waitFor(
  `(() => {
    const n = [...document.querySelectorAll('.lyric-line')].filter(l => {
      const t = l.querySelector('.txt')?.textContent || '';
      return t && t !== '正在取源…' && t !== '暂无歌词';
    }).length;
    return n > 5 ? n : 0;
  })()`,
  60000,
)
console.log('歌词行数:', lines)
// 必须等第一句真正高亮：这首歌有 ~9.5s 前奏，此前 active=-1、没有 .on 行，
// 主题相关的规则全都依赖 .on，过早断言会误判成「主题失效」
const hasOn = await waitFor(`document.querySelectorAll('.lyric-line.on').length || 0`, 30000)
console.log('已出现高亮行:', hasOn ? '是' : '否')
await sleep(800)

// 检查设置面板存在且能切换
console.log('\n=== 1. 外观设置面板 ===')
const menuOk = await evaluate(`(() => {
  const btn = [...document.querySelectorAll('.appearance-btn .icon-btn')][0];
  if (!btn) return 'no button';
  btn.click();
  return 'clicked';
})()`)
console.log('打开菜单:', menuOk)
await sleep(400)
console.log(
  JSON.stringify(
    await evaluate(`(() => {
      const menu = document.querySelector('.appearance-btn .lyric-menu');
      if (!menu) return 'no menu';
      const segs = [...menu.querySelectorAll('.seg')];
      return {
        fields: [...menu.querySelectorAll('.lyric-field > label')].map(l => l.textContent),
        buttons: segs.map(s => s.textContent + (s.classList.contains('on') ? '(选中)' : '')),
        menuRect: (() => { const r = menu.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; })(),
      };
    })()`),
    null,
    2,
  ),
)
await shot('shot-appearance-menu.png')

// 关掉菜单
await evaluate(`(() => {
  const close = document.querySelector('.appearance-btn .lyric-menu-head .icon-btn');
  if (close) close.click(); return !!close;
})()`)
await sleep(300)

// 逐一切换主题，检查 CSS 是否真的生效
console.log('\n=== 2. 歌词主题切换（检查计算样式是否随 data 属性变化） ===')
const themes = ['glass', 'focus', 'flow']
for (const t of themes) {
  await evaluate(`document.documentElement.dataset.lyricTheme = '${t}'`)
  await sleep(700)
  const info = await evaluate(`(() => {
    const html = document.documentElement;
    const on = document.querySelector('.lyric-line.on');
    const off = [...document.querySelectorAll('.lyric-line')].find(l => !l.classList.contains('on'));
    const read = (el) => {
      if (!el) return null;
      const cs = getComputedStyle(el);
      // 流光的扫光动画挂在 .txt 上（渐变是 .txt 的背景），必须单独读子元素
      const txt = el.querySelector('.txt');
      const tcs = txt ? getComputedStyle(txt) : null;
      return {
        transform: cs.transform,
        filter: cs.filter,
        opacity: Number(cs.opacity).toFixed(2),
        fontSize: cs.fontSize,
        txtAnimation: tcs ? tcs.animationName : null,
        txtAnimDur: tcs ? tcs.animationDuration : null,
        txtLayers: tcs ? tcs.backgroundImage.split('linear-gradient').length - 1 : 0,
        txtBlend: tcs ? tcs.backgroundBlendMode : null,
      };
    };
    return { dataAttr: html.dataset.lyricTheme, on: read(on), off: read(off) };
  })()`)
  console.log(
    `[${t}] data=${info.dataAttr}`,
    '\n   当前行:',
    JSON.stringify(info.on),
    '\n   非当前行:',
    JSON.stringify(info.off),
  )
  await shot(`shot-theme-${t}.png`)
}

// 逐一切换背景
console.log('\n=== 3. 背景模式切换（检查 DOM 结构变化） ===')
const bgs = ['blob', 'cover', 'wave']
for (const b of bgs) {
  await evaluate(`document.documentElement.dataset.bgMode = '${b}'`)
  // 背景模式由 prop 驱动 DOM，需真的点菜单按钮才生效；这里直接改 dataset 只为看属性
  await sleep(300)
}
// 真正通过 UI 点按钮切背景（走 React 状态）
for (const b of bgs) {
  const idx = bgs.indexOf(b)
  await evaluate(`(() => {
    const btn = document.querySelector('.appearance-btn .icon-btn');
    if (btn) btn.click();
    return true;
  })()`)
  await sleep(350)
  await evaluate(`(() => {
    const menu = document.querySelector('.appearance-btn .lyric-menu');
    const groups = [...menu.querySelectorAll('.lyric-btnrow.wrap')];
    const bgGroup = groups[1];
    const btn = bgGroup?.querySelectorAll('.seg')[${idx}];
    if (btn) btn.click();
    return !!btn;
  })()`)
  await sleep(700)
  const dom = await evaluate(`(() => ({
    blobs: document.querySelectorAll('.guaq-bg .blob').length,
    cover: document.querySelectorAll('.guaq-bg .bg-cover, .guaq-bg .bg-cover-empty').length,
    scrim: document.querySelectorAll('.guaq-bg .bg-cover-scrim').length,
    wave: document.querySelectorAll('.guaq-bg .bg-wave').length,
    canvasSize: (() => { const c = document.querySelector('.bg-wave'); return c ? c.width + 'x' + c.height : null; })(),
  }))()`)
  console.log(`[${b}]`, JSON.stringify(dom))
  // 关闭菜单再截图，避免菜单遮挡
  await evaluate(`(() => {
    const close = document.querySelector('.appearance-btn .lyric-menu-head .icon-btn');
    if (close) close.click(); return !!close;
  })()`)
  await sleep(500)
  await shot(`shot-bg-${b}.png`)
}

ws.close()
if (child) child.kill()
process.exit(0)
