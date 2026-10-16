// 一次性端到端验证：真实播放一首英文歌，检查歌词面板的译文与行内填充。
// 用法：node scripts/devtools/verify-e2e-lyric.mjs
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
async function waitFor(expr, timeout = 40000) {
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

// 1) 搜索英文歌
console.log('=== 1. 搜索 Shape of You ===')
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
const n = await waitFor(`document.querySelectorAll('.search-row').length || 0`, 40000)
console.log('结果条数:', n)

// 2) 点第一条的播放按钮
console.log('\n=== 2. 播放第一条结果 ===')
await evaluate(`(() => {
  const row = document.querySelector('.search-row');
  const btn = row?.querySelector('.icon-btn.solid');
  if (btn) btn.click();
  return !!btn;
})()`)

// 3) 等真实歌词加载出来（占位行「正在取源…」也是 .lyric-line，必须排除）
await evaluate(`(() => {
  const b = [...document.querySelectorAll('.titlebar-tabs .tab')].find(x => x.textContent.includes('正在播放'));
  if (b) b.click(); return !!b;
})()`)
const gotLyrics = await waitFor(
  `(() => {
    const lines = [...document.querySelectorAll('.lyric-line')];
    const real = lines.filter(l => {
      const t = l.querySelector('.txt')?.textContent || '';
      return t && t !== '正在取源…' && t !== '暂无歌词';
    });
    return real.length > 3 ? real.length : 0;
  })()`,
  60000,
)
console.log('真实歌词行数:', gotLyrics)

// 等待出现高亮行（说明歌词已加载、播放已推进到有歌词的位置）
const playing = await waitFor(
  `(() => {
    const on = document.querySelector('.lyric-line.on');
    return on ? 1 : 0;
  })()`,
  30000,
)
console.log('已有高亮行:', playing ? '是' : '否（可能仍在取源）')

console.log('\n=== 3. 歌词内容检查（译文 / 制作人信息 / 当前行） ===')
console.log(
  JSON.stringify(
    await evaluate(`(() => {
      const lines = [...document.querySelectorAll('.lyric-line')];
      const withTrans = lines.filter(l => l.querySelector('.trans'));
      const onIdx = lines.findIndex(l => l.classList.contains('on'));
      const credits = lines.filter(l => /^(作词|作曲|编曲|制作人|出品|监制|混音)\\s*[:：]/.test(l.querySelector('.txt')?.textContent || ''));
      return {
        total: lines.length,
        withTrans: withTrans.length,
        creditLines: credits.length,
        activeIndex: onIdx,
        first3: lines.slice(0,3).map(l => ({
          txt: (l.querySelector('.txt')?.textContent || '').slice(0,40),
          trans: (l.querySelector('.trans')?.textContent || '').slice(0,30),
        })),
        activeLine: onIdx >= 0 ? {
          txt: (lines[onIdx].querySelector('.txt')?.textContent || '').slice(0,44),
          trans: (lines[onIdx].querySelector('.trans')?.textContent || '').slice(0,30),
        } : null,
      };
    })()`),
    null,
    2,
  ),
)

// 4) 截图歌词面板
const rect = await evaluate(`(() => {
  const el = document.querySelector('.np-lyrics');
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) };
})()`)
if (rect) await shot('shot-e2e-lyrics.png', rect)

ws.close()
if (child) child.kill()
process.exit(0)
