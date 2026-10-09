// 一次性排障脚本：定位「DOM 说文字可见、像素里却看不见」的成因。用完即弃。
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
    clip ? { format: 'png', clip: { ...clip, scale: 2 } } : { format: 'png' },
  )
  writeFileSync(join(OUT, name), Buffer.from(r.data, 'base64'))
  console.log('→', name)
}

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

// A/B 矩阵：同字号同色，每行只变一个变量，全部贴到 search-results 里（继承同样的祖先）
console.log(
  '\n[A/B 注入]',
  await evaluate(`(() => {
    const host = document.querySelector('.search-results');
    host.style.position = 'fixed';
    host.style.left = '40px'; host.style.top = '200px';
    host.style.width = '560px'; host.style.zIndex = '99999';
    host.style.background = '#101018';
    const cases = [
      ['1 裸文本节点', null],
      ['2 font-family:GuaqSans', 'Guaq Sans'],
      ['3 font-family:sans-serif', 'sans-serif'],
      ['4 font-family:inherit', 'inherit'],
      ['5 font:13.5px GuaqSans 简写', 'SHORT'],
      ['6 与行完全同 style', 'ROW'],
    ];
    for (const [label, ff] of cases) {
      const d = document.createElement('div');
      d.style.cssText = 'font-size:13.5px;color:rgb(182,182,200);padding:6px 0;';
      if (ff === 'SHORT') d.style.font = '450 13.5px "Guaq Sans"';
      else if (ff === 'ROW') d.style.font = getComputedStyle(document.querySelector('.row-main b')).font;
      else if (ff) d.style.fontFamily = ff;
      d.textContent = label + '：屋顶 ABC 123';
      host.appendChild(d);
    }
    return cases.length;
  })()`),
)
await sleep(700)
await shot('ab-matrix.png', { x: 36, y: 196, width: 580, height: 210 })

// 直接在真实行里做对照：克隆一份到页面上
await evaluate(`(() => {
  const src = document.querySelector('.search-row');
  const host = document.querySelector('.search-results');
  const c = src.cloneNode(true);
  c.style.position = 'fixed';
  c.style.left = '40px'; c.style.top = '430px'; c.style.width = '560px';
  c.style.zIndex = '99999'; c.style.background = '#101018';
  host.appendChild(c);
  return 1;
})()`)
await sleep(500)
await shot('ab-clone-row.png', { x: 36, y: 426, width: 580, height: 70 })

ws.close()
if (child) child.kill()
if (profile) {
  try {
    rmSync(profile, { recursive: true, force: true })
  } catch {}
}
process.exit(0)
