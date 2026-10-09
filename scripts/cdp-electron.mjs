// 一次性排障脚本：在 Electron 渲染层里复现「搜索结果只显示封面」的现象。用完即弃。
// Electron 不支持 Target.createTarget（报 Not supported），只能 attach 已有的主窗口。
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PORT = 9222
const APP_DIR = process.cwd()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function fetchJson(url, tries = 60) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url)
      if (r.ok) return await r.json()
    } catch {
      /* 还没起来 */
    }
    await sleep(300)
  }
  throw new Error(`调试端口未就绪: ${url}`)
}

let child = null
let profile = null

// 端口已被占用说明用户自己开着应用，直接 attach，不重复启动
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
if (!page) {
  console.log(
    '没有可attach 的 page target:',
    JSON.stringify(
      list.map((t) => ({ type: t.type, url: t.url })),
      null,
      2,
    ),
  )
  process.exit(1)
}

const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((res, rej) => {
  ws.onopen = res
  ws.onerror = () => rej(new Error('目标 ws 连接失败'))
})

let id = 0
const pending = new Map()
const events = []
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data)
  if (m.id && pending.has(m.id)) {
    const { res, rej } = pending.get(m.id)
    pending.delete(m.id)
    m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result)
  } else if (m.method) {
    events.push(m)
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

async function waitFor(expr, timeout = 25000, step = 400) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const v = await evaluate(expr)
    if (v) return v
    await sleep(step)
  }
  return false
}

console.log(
  '主窗口:',
  await evaluate(`window.guaq && window.guaq.isDesktop ? 'ok' : '(无 preload)'`),
)
console.log(
  '切搜索页:',
  await evaluate(`(() => {
    const tabs = [...document.querySelectorAll('.titlebar-tabs .tab')];
    const b = tabs.find(x => x.textContent.includes('搜索'));
    if (b) { b.click(); return 'clicked'; }
    return 'not-found: ' + tabs.map(x => x.textContent).join('|');
  })()`),
)
await sleep(600)

await evaluate(`(() => {
  const inp = document.querySelector('.search-input');
  if (!inp) return 'no-input';
  const s = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  s.call(inp, '周杰伦');
  inp.dispatchEvent(new Event('input', { bubbles: true }));
  return 'typed';
})()`)

const got = await waitFor(`document.querySelectorAll('.search-row').length || 0`, 30000)
console.log('结果条数:', got)

console.log(
  JSON.stringify(
    await evaluate(`(() => {
      const rows = [...document.querySelectorAll('.search-row')];
      const dump = (el) => {
        if (!el) return null;
        const cs = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return {
          text: (el.textContent || '').trim().slice(0, 40),
          color: cs.color,
          opacity: cs.opacity,
          visibility: cs.visibility,
          display: cs.display,
          fontSize: cs.fontSize,
          rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
        };
      };
      const page = document.querySelector('.page') || document.querySelector('.app');
      const main = document.querySelector('.app-main');
      const results = document.querySelector('.search-results');
      return {
        winSize: [innerWidth, innerHeight],
        dpr: devicePixelRatio,
        pageCS: page ? getComputedStyle(page).overflow : null,
        mainRect: main ? main.getBoundingClientRect().toJSON() : null,
        resultsRect: results ? results.getBoundingClientRect().toJSON() : null,
        resultsOverflow: results ? getComputedStyle(results).overflowY : null,
        rowCount: rows.length,
        rows: rows.slice(0, 3).map((r) => ({
          row: dump(r),
          thumb: dump(r.querySelector('.row-thumb')),
          img: dump(r.querySelector('.row-thumb img')),
          imgSrc: (r.querySelector('.row-thumb img') || {}).src ? r.querySelector('.row-thumb img').src.slice(0, 90) : null,
          imgComplete: r.querySelector('.row-thumb img') ? r.querySelector('.row-thumb img').complete : null,
          imgNatural: r.querySelector('.row-thumb img') ? r.querySelector('.row-thumb img').naturalWidth : null,
          rowMain: dump(r.querySelector('.row-main')),
          b: dump(r.querySelector('.row-main b')),
          em: dump(r.querySelector('.row-main em')),
          actions: dump(r.querySelector('.search-actions')),
        })),
        guaqVars: ['--guaq-primary', '--text-hi', '--text-mid'].reduce((a, k) => {
          a[k] = getComputedStyle(document.documentElement).getPropertyValue(k).trim();
          return a;
        }, {}),
      };
    })()`),
    null,
    2,
  ),
)

// 截图取证：DOM 说文字可见，但用户看不到——只有像素能作证
const shot = await send('Page.captureScreenshot', { format: 'png' })
writeFileSync(join(APP_DIR, '.electron-data', 'probe-search.png'), Buffer.from(shot.data, 'base64'))
console.log('截图: .electron-data/probe-search.png')

const logs = events
  .filter(
    (e) =>
      e.method === 'Runtime.consoleAPICalled' ||
      e.method === 'Log.entryAdded' ||
      e.method === 'Runtime.exceptionThrown',
  )
  .map((e) => {
    if (e.method === 'Log.entryAdded') return `[log:${e.params.entry.level}] ${e.params.entry.text}`
    if (e.method === 'Runtime.exceptionThrown')
      return `[exc] ${e.params.exceptionDetails.text} ${e.params.exceptionDetails.exception?.description || ''}`
    return `[console:${e.params.type}] ${e.params.args.map((a) => a.value ?? a.description ?? '').join(' ')}`
  })
console.log('--- CONSOLE ---')
console.log(logs.join('\n') || '(无)')

ws.close()
if (child) child.kill()
if (profile) {
  try {
    rmSync(profile, { recursive: true, force: true })
  } catch {}
}
process.exit(0)
