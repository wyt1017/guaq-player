// 冒烟测试：应用是否正常挂载、各视图是否可切换、有无运行时报错。
import { launchElectron, waitForCdp } from '../lib/electron-launch.mjs'

const PORT = 9232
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
const errors = []
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data)
  if (m.method === 'Runtime.exceptionThrown') {
    errors.push(m.params?.exceptionDetails?.exception?.description || 'unknown')
  }
  if (m.method === 'Runtime.consoleAPICalled' && m.params?.type === 'error') {
    errors.push(m.params.args?.map((a) => a.value ?? a.description).join(' ') || 'console.error')
  }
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
await sleep(3000)
const ev = async (e) => {
  const r = await send('Runtime.evaluate', {
    expression: e,
    returnByValue: true,
    awaitPromise: true,
  })
  if (r.exceptionDetails) return { __err: r.exceptionDetails.exception?.description }
  return r.result.value
}

console.log('=== 1. 应用是否挂载 ===')
console.log(
  JSON.stringify(
    await ev(`(() => ({
      root: !!document.getElementById('root'),
      appMounted: !!document.querySelector('.app'),
      titlebar: !!document.querySelector('.titlebar'),
      bg: !!document.querySelector('.guaq-bg'),
      blobs: document.querySelectorAll('.guaq-bg .blob').length,
      htmlData: {
        lyricTheme: document.documentElement.dataset.lyricTheme,
        bgMode: document.documentElement.dataset.bgMode,
      },
      tabs: [...document.querySelectorAll('.titlebar-tabs .tab')].map(t => t.textContent.trim()),
    }))()`),
    null,
    2,
  ),
)

console.log('\n=== 2. 逐视图切换 ===')
for (const label of ['正在播放', '搜索', '排行', '队列', '收藏', '统计']) {
  const r = await ev(`(() => {
    const b = [...document.querySelectorAll('.titlebar-tabs .tab')].find(x => x.textContent.includes(${JSON.stringify(label)}));
    if (!b) return 'no tab';
    b.click();
    return 'clicked';
  })()`)
  await sleep(500)
  const main = await ev(`(() => {
    const m = document.querySelector('.app-main');
    return { childCount: m ? m.children.length : -1, firstChild: m && m.children[0] ? m.children[0].className : null };
  })()`)
  console.log(`  ${label}: ${r} → ${JSON.stringify(main)}`)
}

console.log('\n=== 3. 运行时报错 ===')
console.log(errors.length ? errors.slice(0, 5).join('\n---\n') : '✅ 无异常')

ws.close()
if (child) child.kill()
process.exit(0)
