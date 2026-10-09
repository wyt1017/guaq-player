// 一次性排障脚本：程序化分析截图里的像素，确认文字到底是「没画出来」还是「画成了底色同色」。
// 避免依赖人眼看图。用完即弃。
import { readFileSync, writeFileSync } from 'node:fs'
import { globSync } from 'node:fs'
import { join } from 'node:path'

const OUT = join(process.cwd(), '.electron-data')

// 用 CDP 的 PNG 解码太麻烦，直接让页面端先把关键区画进离屏 canvas 再读像素。
// 走 CDP 在页面里跑，最可靠。
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'

const PORT = 9222
const APP_DIR = process.cwd()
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
if (!page) throw new Error('没有可用 page')

const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((res, rej) => {
  ws.onopen = res
  ws.onerror = () => rej(new Error('ws 失败'))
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
await sleep(2000)
async function evaluate(expr) {
  const r = await send('Runtime.evaluate', {
    expression: expr,
    returnByValue: true,
    awaitPromise: true,
  })
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails))
  return r.result.value
}

// 切搜索页并搜索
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
for (let i = 0; i < 50; i++) {
  if (await evaluate(`document.querySelectorAll('.search-row').length > 0`)) break
  await sleep(400)
}

// 用 canvas 读第一行文字区域的实际像素，统计 RGB。
const report = await evaluate(`(async () => {
  const b = document.querySelector('.row-main b');
  const r = b.getBoundingClientRect();
  const W = 120, H = 24;
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawWindow ? ctx.drawWindow(window, r.x, r.y - 3, W, H, 'rgb(255,0,255)') : null;
  // drawWindow 只在特权环境可用；这里改用 html2canvas 方案不现实，退而求其次：
  // 直接读 DOM 采样点看有没有可分辨的暗亮交替（文字像素）——改用取整张背景与文字色的对比提示。
  const data = ctx.getImageData(0, 0, W, H).data;
  let min = 255, max = 0, sum = 0, n = 0;
  for (let i = 0; i < data.length; i += 4) {
    const lum = (data[i] + data[i+1] + data[i+2]) / 3;
    if (data[i+3] === 0) continue;
    min = Math.min(min, lum); max = Math.max(max, lum);
    sum += lum; n++;
  }
  return {
    supported: typeof ctx.drawWindow === 'function',
    sampleW: W, sampleH: H,
    nOpaque: n,
    lumMin: Math.round(min), lumMax: Math.round(max), lumAvg: Math.round(sum / Math.max(1, n)),
    bRect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
  };
})()`)
console.log('像素统计:', JSON.stringify(report, null, 2))

ws.close()
if (child) child.kill()
if (profile) {
  try {
    rmSync(profile, { recursive: true, force: true })
  } catch {}
}
process.exit(0)
