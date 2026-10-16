// 确认影响面：占位被 flex 压缩后，列表到底能不能滚到后面的条目。
import { launchElectron, waitForCdp } from '../lib/electron-launch.mjs'

const PORT = 9230
const APP_DIR = process.cwd()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let child = null
const alive = await waitForCdp(`http://127.0.0.1:${PORT}/json/version`, 1).then(
  () => true,
  () => false,
)
if (!alive) ({ child } = await launchElectron({ port: PORT, cwd: APP_DIR }))

const list = await waitForCdp(`http://127.0.0.1:${PORT}/json/list`)
const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((res, rej) => {
  ws.onopen = res
  ws.onerror = () => rej(new Error('ws fail'))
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
const send = (method, params = {}) => {
  const mid = ++id
  return new Promise((res, rej) => {
    pending.set(mid, { res, rej })
    ws.send(JSON.stringify({ id: mid, method, params }))
  })
}
await send('Runtime.enable')
await send('Page.enable')
await sleep(2500)
const ev = async (e) => {
  const r = await send('Runtime.evaluate', {
    expression: e,
    returnByValue: true,
    awaitPromise: true,
  })
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails))
  return r.result.value
}
async function waitFor(expr, timeout = 45000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    const v = await ev(expr)
    if (v) return v
    await sleep(500)
  }
  return false
}

await ev(`(() => {
  const b = [...document.querySelectorAll('.titlebar-tabs .tab')].find(x => x.textContent.includes('搜索'));
  if (b) b.click(); return 1;
})()`)
await sleep(700)
await ev(`(() => {
  const inp = document.querySelector('.search-input');
  const s = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  s.call(inp, '周杰伦');
  inp.dispatchEvent(new Event('input', { bubbles: true }));
  inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  return 1;
})()`)
await waitFor(`document.querySelectorAll('.search-row').length || 0`, 45000)

// 反复滚到底，看最终能到达第几条
console.log('=== 反复滚动到底，观察能否到达列表末尾 ===')
for (let i = 0; i < 6; i++) {
  await ev(`(() => {
    const b = document.querySelector('.search-results');
    b.scrollTop = b.scrollHeight;
    return b.scrollTop;
  })()`)
  await sleep(800)
  const s = await ev(`(() => {
    const box = document.querySelector('.search-results');
    const rows = [...box.querySelectorAll('.search-row')];
    const last = rows[rows.length - 1];
    const spacers = [...box.children].filter(c => !c.classList.contains('search-row'));
    return {
      scrollTop: Math.round(box.scrollTop),
      scrollHeight: box.scrollHeight,
      clientHeight: box.clientHeight,
      maxScroll: box.scrollHeight - box.clientHeight,
      renderedRows: rows.length,
      lastRowTitle: last ? (last.querySelector('.row-title b')?.textContent || '').slice(0, 20) : null,
      spacerStyleH: spacers.map(c => c.style.height),
      spacerRectH: spacers.map(c => Math.round(c.getBoundingClientRect().height)),
      // 是否已到底
      atBottom: Math.abs(box.scrollTop - (box.scrollHeight - box.clientHeight)) < 2,
    };
  })()`)
  console.log(`第${i + 1}次:`, JSON.stringify(s))
}

console.log('\n=== 期望 vs 实际总高度 ===')
const expect = await ev(`(() => {
  const box = document.querySelector('.search-results');
  const m = /共 (\\d+) 首/.exec(document.querySelector('.search-count')?.textContent || '');
  const total = m ? Number(m[1]) : 0;
  // 真实步进 58px（56 行高 + 2 gap），加容器上下 padding 4+6
  return { total, expectedHeight: total * 58 + 10, actualScrollHeight: box.scrollHeight };
})()`)
console.log(JSON.stringify(expect, null, 2))
console.log(
  expect.actualScrollHeight < expect.expectedHeight * 0.9
    ? '❌ 实际总高明显小于期望 → 虚拟滚动高度算错，末尾条目无法滚到'
    : '✅ 高度基本吻合',
)

ws.close()
if (child) child.kill()
process.exit(0)
