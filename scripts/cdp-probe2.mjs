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

console.log(
  '\n[命中测试]',
  JSON.stringify(
    await evaluate(`(() => {
      const b = document.querySelector('.row-main b');
      const r = b.getBoundingClientRect();
      const cx = Math.round(r.x + 20), cy = Math.round(r.y + r.height / 2);
      const stack = document.elementsFromPoint(cx, cy).slice(0, 6).map(e => e.className || e.tagName);
      const node = b.firstChild;
      const range = document.createRange();
      range.selectNodeContents(b);
      const rr = range.getBoundingClientRect();
      const cs = getComputedStyle(b);
      return {
        hitAt: [cx, cy],
        stack,
        textNodeType: node.nodeType,
        textNodeValue: node.nodeValue,
        rangeRect: { x: Math.round(rr.x), y: Math.round(rr.y), w: Math.round(rr.width), h: Math.round(rr.height) },
        webkitTextFillColor: cs.webkitTextFillColor,
        textShadow: cs.textShadow,
        textIndent: cs.textIndent,
        letterSpacing: cs.letterSpacing,
        wordSpacing: cs.wordSpacing,
        textTransform: cs.textTransform,
        fontSynthesis: cs.fontSynthesis,
        // 逐层祖先里是否有把字藏掉的属性
        ancestors: (() => {
          const out = [];
          for (let e = b; e && e !== document.documentElement; e = e.parentElement) {
            const s = getComputedStyle(e);
            out.push({
              el: e.className || e.tagName,
              color: s.color,
              fill: s.webkitTextFillColor,
              opacity: s.opacity,
              visibility: s.visibility,
              filter: s.filter,
              mixBlend: s.mixBlendMode,
              mask: s.maskImage,
              webkitMask: s.webkitMaskImage,
              clipPath: s.clipPath,
              isolation: s.isolation,
              transform: s.transform,
              scale: s.scale,
              zoom: s.zoom,
              overflow: s.overflow,
              writingMode: s.writingMode,
              fontSize: s.fontSize,
            });
          }
          return out;
        })(),
      };
    })()`),
    null,
    2,
  ),
)

// 对照：同字体同尺寸，插到 body 上能否显字
await evaluate(`(() => {
  const d = document.createElement('div');
  d.style.cssText =
    'position:fixed;left:60px;top:300px;z-index:99999;font:450 13.5px "Guaq Sans";color:#b6b6c8;background:#1a1a24;padding:10px;width:400px';
  d.innerHTML = '<div>屋顶 ABC 123</div>';
  document.body.appendChild(d);
  // 再插一个用 body 默认字体的
  const d2 = document.createElement('div');
  d2.style.cssText =
    'position:fixed;left:60px;top:380px;z-index:99999;font:450 13.5px sans-serif;color:#b6b6c8;background:#1a1a24;padding:10px;width:400px';
  d2.textContent = '屋顶 ABC 123 (sans-serif)';
  document.body.appendChild(d2);
  return 1;
})()`)
await sleep(600)
await shot('shot-ab.png', { x: 50, y: 290, width: 440, height: 140 })

ws.close()
if (child) child.kill()
if (profile) {
  try {
    rmSync(profile, { recursive: true, force: true })
  } catch {}
}
process.exit(0)
