// 一次性排障脚本：用 CDP 驱动真实浏览器复现「搜索结果只显示封面」的现象。
// 用完即弃，不属于生产代码。
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
const URL_ = process.argv[2] || 'http://localhost:5180/'
const profile = mkdtempSync(join(tmpdir(), 'guaq-cdp-'))

const child = spawn(
  EDGE,
  [
    '--headless=new',
    '--remote-debugging-port=9333',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--user-data-dir=' + profile,
    'about:blank',
  ],
  { stdio: 'ignore' },
)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function getWsUrl() {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch('http://127.0.0.1:9333/json/version')
      const j = await r.json()
      if (j.webSocketDebuggerUrl) return j.webSocketDebuggerUrl
    } catch {
      /* 还没起来 */
    }
    await sleep(250)
  }
  throw new Error('CDP 未就绪')
}

const ws = new WebSocket(await getWsUrl())
await new Promise((res, rej) => {
  ws.onopen = res
  ws.onerror = () => rej(new Error('ws 连接失败'))
})

let id = 0
const pending = new Map()
const events = []
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data)
  if (msg.id && pending.has(msg.id)) {
    const { res, rej } = pending.get(msg.id)
    pending.delete(msg.id)
    msg.error ? rej(new Error(JSON.stringify(msg.error))) : res(msg.result)
  } else if (msg.method) {
    events.push(msg)
  }
}

function send(method, params = {}, sessionId) {
  const mid = ++id
  return new Promise((res, rej) => {
    pending.set(mid, { res, rej })
    ws.send(JSON.stringify({ id: mid, method, params, sessionId }))
  })
}

// 开新标签并attach
const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
await send('Runtime.enable', {}, sessionId)
await send('Log.enable', {}, sessionId)
await send('Page.enable', {}, sessionId)
await send('Page.navigate', { url: URL_ }, sessionId)
await sleep(3500)

async function evaluate(expr) {
  const r = await send(
    'Runtime.evaluate',
    { expression: expr, returnByValue: true, awaitPromise: true },
    sessionId,
  )
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails))
  return r.result.value
}

// 切到搜索页并搜索
await evaluate(`(() => {
  const btns = [...document.querySelectorAll('.titlebar-tabs .tab')];
  const b = btns.find(x => x.textContent.includes('搜索'));
  if (b) b.click();
  return btns.map(x => x.textContent);
})()`)
await sleep(600)

await evaluate(`(() => {
  const inp = document.querySelector('.search-input');
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  setter.call(inp, '周杰伦');
  inp.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
})()`)
await sleep(4000)

const probe = await evaluate(`(() => {
  const rows = [...document.querySelectorAll('.search-row')];
  const out = { count: rows.length, rows: [] };
  for (const r of rows.slice(0, 3)) {
    const main = r.querySelector('.row-main');
    const b = main && main.querySelector('b');
    const em = main && main.querySelector('em');
    const cs = main ? getComputedStyle(main) : null;
    const cb = b ? getComputedStyle(b) : null;
    out.rows.push({
      html: r.outerHTML.slice(0, 300),
      mainRect: main ? main.getBoundingClientRect().toJSON() : null,
      mainDisplay: cs ? cs.display : null,
      mainColor: cs ? cs.color : null,
      bText: b ? b.textContent : null,
      bColor: cb ? cb.color : null,
      bFontSize: cb ? cb.fontSize : null,
      emText: em ? em.textContent : null,
      rowRect: r.getBoundingClientRect().toJSON(),
      thumbRect: r.querySelector('.row-thumb') ? r.querySelector('.row-thumb').getBoundingClientRect().toJSON() : null,
    });
  }
  return out;
})()`)

console.log(JSON.stringify(probe, null, 2))

// 收集控制台错误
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
child.kill()
try {
  rmSync(profile, { recursive: true, force: true })
} catch {}
process.exit(0)
