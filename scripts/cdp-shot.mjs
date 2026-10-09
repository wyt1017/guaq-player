// 一次性排障脚本：定位「DOM 说文字可见、像素里却看不见」的成因。用完即弃。
// 手段：拿 fontFace 状态 + 文字量宽对比 + 局部放大截图 + 逐项改样式后复拍。
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PORT = 9222
const APP_DIR = process.cwd()
const OUT = join(APP_DIR, '.electron-data')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function fetchJson(url, tries = 60) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url)
      if (r.ok) return await r.json()
    } catch {
      /* 等 */
    }
    await sleep(300)
  }
  throw new Error(`端口未就绪: ${url}`)
}

let child = null
let profile = null
const alive = await fetchJson(`http://127.0.0.1:${PORT}/json/version`, 1).then(
  () => true,
  () => false,
)
if (!alive) {
  profile = mkdtempSync(join(tmpdir(), 'guaq-el-'))
  child = spawn(
    join(APP_DIR, 'node_modules', 'electron', 'dist', 'electron.exe'),
    ['.', `--remote-debugging-port=${PORT}`],
    {
      cwd: APP_DIR,
      stdio: 'ignore',
    },
  )
}

const list = await fetchJson(`http://127.0.0.1:${PORT}/json/list`)
const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
if (!page) throw new Error('没有可attach 的 page target')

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
for (const d of ['Runtime', 'Log', 'Page']) await send(`${d}.enable`)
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
async function waitFor(expr, timeout = 25000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    const v = await evaluate(expr)
    if (v) return v
    await sleep(400)
  }
  return false
}
async function shot(name, clip) {
  const r = await send(
    'Page.captureScreenshot',
    clip ? { format: 'png', clip: { ...clip, scale: 3 } } : { format: 'png' },
  )
  writeFileSync(join(OUT, name), Buffer.from(r.data, 'base64'))
  console.log('→', name)
}

// 切到搜索页并搜索
await evaluate(`(() => {
  const b = [...document.querySelectorAll('.titlebar-tabs .tab')].find(x => x.textContent.includes('搜索'));
  if (b) b.click();
  return !!b;
})()`)
await sleep(500)
await evaluate(`(() => {
  const inp = document.querySelector('.search-input');
  const s = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  s.call(inp, '周杰伦');
  inp.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
})()`)
console.log(
  '结果条数:',
  await waitFor(`document.querySelectorAll('.search-row').length || 0`, 30000),
)

// ── 1. 字体到底加载成功了吗 ──
console.log(
  '\n[1] 字体状态',
  JSON.stringify(
    await evaluate(`(() => {
      const faces = [...document.fonts].map(f => ({ family: f.family, weight: f.weight, status: f.status }));
      const c = document.createElement('canvas').getContext('2d');
      const m = (font) => { c.font = font; return Math.round(c.measureText('屋顶屋顶').width * 100) / 100; };
      return {
        status: document.fonts.status,
        size: document.fonts.size,
        faces,
        checkGuaq: document.fonts.check('13.5px "Guaq Sans"', '屋顶'),
        widthGuaq: m('13.5px "Guaq Sans"'),
        widthSans: m('13.5px sans-serif'),
        widthSerif: m('13.5px serif'),
        rowFontFamily: getComputedStyle(document.querySelector('.row-main b')).fontFamily,
        rowFont: getComputedStyle(document.querySelector('.row-main b')).font,
        tabFont: getComputedStyle(document.querySelector('.tab')).font,
      };
    })()`),
    null,
    2,
  ),
)

// ── 2. 局部放大：第一行文字区域 ──
const box = await evaluate(`(() => {
  const r = document.querySelector('.search-row').getBoundingClientRect();
  return { x: r.x + 50, y: r.y, width: 420, height: r.height };
})()`)
await shot('shot-1-baseline.png', box)

// ── 3. 逐项排除：改字体 / 改颜色 / 去动画 / 去滤镜，看哪一项能让字出现 ──
const steps = [
  [
    '2-font-monospace',
    `document.querySelectorAll('.row-main b, .row-main em').forEach(e => e.style.fontFamily = 'monospace')`,
  ],
  [
    '3-color-red',
    `document.querySelectorAll('.row-main b, .row-main em').forEach(e => e.style.color = '#ff2d2d')`,
  ],
  [
    '4-no-animation',
    `document.querySelectorAll('*').forEach(e => { e.style.animation = 'none'; e.style.transition = 'none' })`,
  ],
  [
    '5-no-filter',
    `for (const e of document.querySelectorAll('.app, .app-main, .search-page, .search-results, .row, .row-main, .row-main b, .row-main em')) { e.style.filter = 'none'; e.style.backdropFilter = 'none'; e.style.maskImage = 'none'; e.style.webkitMaskImage = 'none' }`,
  ],
]
for (const [name, expr] of steps) {
  console.log('施加', name, '->', await evaluate(`(() => { ${expr}; return 1 })()`))
  await sleep(400)
  await shot(`shot-${name}.png`, box)
}

// ── 4. 对照组：同样字体写在 body 上，看是否整体都不显字 ──
await evaluate(`(() => {
  const d = document.createElement('div');
  d.id = 'probe-ab';
  d.style.cssText = 'position:fixed;left:40px;top:300px;z-index:9999;font:13.5px "Guaq Sans";color:#b6b6c8;background:#111;padding:8px';
  d.textContent = 'GUAQ 对照 屋顶屋顶 123';
  document.body.appendChild(d);
  return 1;
})()`)
await sleep(500)
await shot('shot-6-ab.png', { x: 30, y: 290, width: 420, height: 70 })

ws.close()
if (child) child.kill()
if (profile) {
  try {
    rmSync(profile, { recursive: true, force: true })
  } catch {}
}
process.exit(0)
