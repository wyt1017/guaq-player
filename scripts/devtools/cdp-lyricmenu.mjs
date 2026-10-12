// 一次性排障脚本：用 CDP 在真实 Electron 里打开桌面歌词设置菜单，
// 逐色块做命中测试（elementFromPoint）与真实点击，定位「点不中/点不动」的根因。
// 用完即弃，不属于生产代码。
import { launchElectron, waitForCdp } from '../lib/electron-launch.mjs'

const PORT = 9222
const APP_DIR = process.cwd()

async function fetchJson(url, tries = 60) {
  return waitForCdp(url, tries)
}

let child = null
const alive = await fetchJson(`http://127.0.0.1:${PORT}/json/version`, 1).then(
  () => true,
  () => false,
)
console.log('端口 9222 已有实例(attach):', alive)
if (!alive) {
  // 统一启动适配：剔除 ELECTRON_RUN_AS_NODE、必要时自动补 --no-sandbox
  ;({ child } = await launchElectron({ port: PORT, cwd: APP_DIR }))
  child.on('exit', (code) => console.log('[,] electron 退出 code=', code))
}

const list = await fetchJson(`http://127.0.0.1:${PORT}/json/list`)
const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
if (!page) {
  console.log(
    '没有可 attach 的 page target（应用可能已在运行且未开调试端口）:',
    JSON.stringify(
      list.map((t) => ({ type: t.type, url: t.url })),
      null,
      2,
    ),
  )
  if (child) child.kill()
  process.exit(1)
}

console.log('目标页面:', page.url, '| type:', page.type)
const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((res, rej) => {
  ws.onopen = res
  ws.onerror = (e) => rej(new Error('目标 ws 连接失败: ' + (e && e.message)))
})
ws.onclose = (e) => console.log('[!] ws 关闭 code=', e.code, e.reason)
ws.onerror = (e) => console.log('[!] ws 错误', e && e.message)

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
function send(method, params = {}, timeoutMs = 15000) {
  const mid = ++id
  return new Promise((res, rej) => {
    const timer = setTimeout(() => {
      pending.delete(mid)
      rej(new Error('CDP 超时: ' + method))
    }, timeoutMs)
    pending.set(mid, {
      res: (v) => {
        clearTimeout(timer)
        res(v)
      },
      rej: (e) => {
        clearTimeout(timer)
        rej(e)
      },
    })
    ws.send(JSON.stringify({ id: mid, method, params }))
  })
}
async function evaluate(expr) {
  const r = await send('Runtime.evaluate', {
    expression: expr,
    returnByValue: true,
    awaitPromise: true,
  })
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails))
  return r.result.value
}

await send('Runtime.enable')
await sleep(2500)

// 1) 切到「正在播放」并打开歌词设置菜单
console.log(
  '切页:',
  await evaluate(`(() => {
    const tabs = [...document.querySelectorAll('.titlebar-tabs .tab')];
    const t = tabs.find((x) => /正在|播放/.test(x.textContent)) || tabs[0];
    if (t) { t.click(); return 'clicked:' + t.textContent.trim(); }
    return 'not-found:' + tabs.map((x) => x.textContent.trim()).join('|');
  })()`),
)
await sleep(800)

console.log(
  '开菜单:',
  await evaluate(`(() => {
    const btn = document.querySelector('.np-lyric-btn .icon-btn');
    if (!btn) return 'no-lyric-btn';
    btn.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    return 'contextmenu-dispatched';
  })()`),
)
await sleep(500)
console.log('菜单存在:', await evaluate(`!!document.querySelector('.lyric-menu')`))

// 2) 逐色块命中测试 + 真实点击（读 localStorage 验证是否真的写进去了）
const probe = await evaluate(`(() => {
  const KEY = 'guaq.lyricPrefs';
  const read = () => { try { return JSON.parse(localStorage.getItem(KEY) || 'null'); } catch { return null; } };
  const menu = document.querySelector('.lyric-menu');
  if (!menu) return { error: 'no-menu' };
  const rows = [...menu.querySelectorAll('.lyric-swatches')];
  const labelOf = (row) => {
    const f = row.closest('.lyric-field');
    return f ? (f.querySelector('label') || {}).textContent : '?';
  };
  const out = [];
  rows.forEach((row) => {
    const items = [...row.children];
    items.forEach((el) => {
      const r = el.getBoundingClientRect();
      const cx = Math.round(r.left + r.width / 2);
      const cy = Math.round(r.top + r.height / 2);
      const top = document.elementFromPoint(cx, cy);
      const cs = getComputedStyle(el);
      const before = read();
      const beforeVal = before ? { cur: before.cur, dim: before.dim } : null;
      // 真实点击：落在命中元素上并冒泡
      if (top) top.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      const after = read();
      const afterVal = after ? { cur: after.cur, dim: after.dim } : null;
      out.push({
        field: labelOf(row),
        text: (el.textContent || '').trim(),
        tag: el.tagName,
        rect: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)],
        pointerEvents: cs.pointerEvents,
        visibility: cs.visibility,
        topEl: top ? top.tagName + (top.className ? '.' + String(top.className).replace(/\\s+/g, '.') : '') : null,
        hitSelf: top ? el === top || el.contains(top) : false,
        changed: JSON.stringify(beforeVal) !== JSON.stringify(afterVal),
        beforeVal,
        afterVal,
      });
      top && null;
    });
  });
  // 自定义取色器的 label 与 input 尺寸对比
  const pickers = [...menu.querySelectorAll('.lyric-picker')].map((lb) => {
    const inp = lb.querySelector('input');
    const lr = lb.getBoundingClientRect();
    const ir = inp ? inp.getBoundingClientRect() : null;
    return {
      labelRect: [Math.round(lr.left), Math.round(lr.top), Math.round(lr.width), Math.round(lr.height)],
      inputRect: ir ? [Math.round(ir.left), Math.round(ir.top), Math.round(ir.width), Math.round(ir.height)] : null,
      inputPos: inp ? getComputedStyle(inp).position : null,
      labelPos: getComputedStyle(lb).position,
    };
  });
  return { rows: out, pickers };
})()`)
console.log(JSON.stringify(probe, null, 2))

ws.close()
if (child) child.kill()
process.exit(0)
