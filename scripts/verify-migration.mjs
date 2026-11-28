// 「老用户升级到登录版」的数据迁移验证（真实源码 + 真实 origin + 真实数据副本）。
//
//   node scripts/verify-migration.mjs
//
// 为什么要这么绕：
//   1. `claimLocalData` 的失败是**静默**的（整体 try/catch，抛错就 return 0），
//      而它要搬的是用户全部听歌历史与收藏，所以必须跑真实代码，不能 mock。
//   2. localStorage 按 origin 隔离：vite dev 下页面 origin 是 http://localhost:xxxx，
//      安装版是 file://，两者根本不是同一份存储（实测踩过：换成真实数据副本后
//      读到的仍是 dev 自己的空数据）。所以这里**不启 vite**，直接加载 dist 产物
//      （file:// origin），再用 esbuild 把真实源码打成 IIFE 注入页面执行。
//   3. 动真实数据前先整目录备份；测试 uid 带时间戳；最后做「清理后逐字节比对基线」。
import { mkdir, writeFile, cp, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { build } from 'esbuild'
import { launchElectron, waitForCdp } from './lib/electron-launch.mjs'

const ROOT = process.cwd()
const LS_DIR = path.join(ROOT, '.electron-data/session/Local Storage')
const WORK = path.join(ROOT, 'logs', '.migrate-test')
const CDP_PORT = 9333

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? '  [OK]' : '  [FAIL]'} ${name}${detail ? ` — ${detail}` : ''}`)
}

let app = null
let ws = null

// ── 0) 备份真实数据 ────────────────────────────────────────────
await mkdir(WORK, { recursive: true })
const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const lsBackup = path.join(WORK, `LS-backup-${stamp}`)
if (!existsSync(LS_DIR)) {
  console.log(`找不到数据目录：${LS_DIR}`)
  process.exit(1)
}
await cp(LS_DIR, lsBackup, { recursive: true })
console.log(`已备份当前 Local Storage → ${lsBackup}`)

// ── 1) 把真实源码打成可注入的 IIFE ────────────────────────────
const entry = path.join(WORK, 'entry.ts')
await writeFile(
  entry,
  `export * from '../../src/lib/accountScope'
export * as P from '../../src/lib/playStats'
export * as S from '../../src/hooks/player/persistence'
`,
  'utf8',
)
const bundlePath = path.join(WORK, 'bundle.js')
await build({
  entryPoints: [entry],
  bundle: true,
  format: 'iife',
  globalName: '__MIG',
  platform: 'browser',
  target: 'es2022',
  outfile: bundlePath,
  logLevel: 'error',
})
const bundleCode = await readFile(bundlePath, 'utf8')
console.log(`源码包已生成：${(bundleCode.length / 1024).toFixed(1)} KB`)

// ── 2) 起 Electron（加载 dist 产物 → file:// origin）────────────
delete process.env.VITE_DEV_SERVER_URL
const launched = await launchElectron({ port: CDP_PORT, stdio: 'ignore' })
app = launched.child
console.log(`Electron 已启动 (no-sandbox=${launched.noSandbox})`)

const list = await waitForCdp(`http://127.0.0.1:${CDP_PORT}/json/list`)
const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
if (!page) throw new Error('没有可 attach 的 page target')

ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((res, rej) => {
  ws.onopen = res
  ws.onerror = () => rej(new Error('CDP 连接失败'))
})

let msgId = 0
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
  const id = ++msgId
  return new Promise((res, rej) => {
    pending.set(id, { res, rej })
    ws.send(JSON.stringify({ id, method, params }))
  })
}
async function evaluate(expression) {
  const r = await send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  })
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 600))
  return r.result.value
}

await send('Runtime.enable')
let mounted = false
for (let i = 0; i < 80; i++) {
  try {
    if (
      await evaluate(`!!window.guaq && (document.getElementById('root')?.children.length || 0) > 0`)
    ) {
      mounted = true
      break
    }
  } catch {
    /* 页面还在加载 */
  }
  await sleep(400)
}
if (!mounted) throw new Error('渲染层未挂载')
const href = await evaluate('location.href')
console.log(`页面地址：${href.slice(0, 44)}…`)
await sleep(1200)

// ── 3) 注入真实源码 ───────────────────────────────────────────
await evaluate(bundleCode)
check(
  '真实源码已注入页面（claimLocalData 可用）',
  (await evaluate(`typeof __MIG.claimLocalData === 'function'`)) === true,
)

// ── 3.5) 可选：还原成「未登录老用户」的干净起点 ────────────────
// 这台机器的数据此前登录过（已有 @uid 副本与认领标记），直接测会因
// CLAIM_FLAG 存在而恒返回 0。GUAQ_TEST_PREPARE=1 时把账号桶的数据提回
// 未登录桶并清掉标记——模拟「升级前从没登录过」的真实场景。
if (process.env.GUAQ_TEST_PREPARE === '1') {
  const prep = await evaluate(`(() => {
    const bases = new Map()
    const doomed = []
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)
      if (!k || k.indexOf('guaq') !== 0) continue
      const at = k.indexOf('@')
      if (at > 0) { bases.set(k.slice(0, at), localStorage.getItem(k)); doomed.push(k) }
    }
    for (const [b, v] of bases) localStorage.setItem(b, v)
    doomed.forEach((k) => localStorage.removeItem(k))
    localStorage.removeItem('guaq.scope')
    localStorage.removeItem('guaq.scope.claimed')
    return { wrote: bases.size, removed: doomed.length }
  })()`)
  console.log(`已还原干净起点：${prep.wrote} 个 key 提回未登录桶，删除 ${prep.removed} 个账号副本`)
  await sleep(1000)
}

// ── 4) 基线 ───────────────────────────────────────────────────
const SNAP = `(() => {
  const out = {}
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i)
    if (k && k.indexOf('guaq') === 0) out[k] = localStorage.getItem(k)
  }
  return out
})()`
const BIZ = `(() => {
  const sum = __MIG.P.getStatsReport(14).summary
  return {
    todaySec: __MIG.P.getTodayRow().seconds,
    days: __MIG.P.getAllDailyRows(180).length,
    totalPlays: sum.totalPlayCount,
    totalSec: sum.totalSeconds,
    favorites: __MIG.S.loadFavorites().length,
    playlists: __MIG.S.loadPlaylists().length,
    queue: __MIG.S.loadQueue().length,
  }
})()`

const base = await evaluate(SNAP)
const baseKeys = Object.keys(base)
const bizLocal = await evaluate(BIZ)
console.log(`\n基线：${baseKeys.length} 个 guaq key，合计 ${JSON.stringify(base).length} 字节`)
console.log(`基线业务数据：${JSON.stringify(bizLocal)}\n`)
if (baseKeys.length === 0)
  throw new Error('当前 Local Storage 里没有 guaq 数据，请先放入真实数据副本')

const TEST_UID = `verify${Date.now()}`
const OTHER_UID = `other${Date.now()}`

const dirty = baseKeys.filter((k) => k.includes('@'))
check('起点干净（无残留账号分仓 key）', dirty.length === 0, dirty.slice(0, 3).join(','))
const notScoped = baseKeys.filter(
  (k) =>
    k.startsWith('guaq.') && !k.includes('@') && !['guaq.scope', 'guaq.scope.claimed'].includes(k),
)
console.log(`  可认领的未登录 key：${notScoped.join(', ')}`)

// ── 5) 真实迁移 ───────────────────────────────────────────────
const copied = await evaluate(`__MIG.claimLocalData('${TEST_UID}')`)
// 与 claimLocalData 的过滤条件严格对齐：只认 `guaq.` 前缀（冒号形式的
// guaq:search-history 不在其中），跳过作用域标记与认领标记
const claimable = (k) =>
  k.startsWith('guaq.') && !k.includes('@') && k !== 'guaq.scope' && k !== 'guaq.scope.claimed'
const expected = baseKeys.filter(claimable).length
check(
  '认领 key 数 == 未登录桶业务 key 数',
  copied === expected,
  `copied=${copied} expected=${expected}`,
)

const after = await evaluate(SNAP)

const missing = []
const mismatch = []
for (const k of baseKeys) {
  if (!claimable(k)) continue
  const copy = after[`${k}@${TEST_UID}`]
  if (copy === undefined) missing.push(k)
  else if (copy !== base[k]) mismatch.push(k)
}
check('每个业务 key 都有账号副本', missing.length === 0, missing.join(', '))
check('账号副本与原值逐字节一致', mismatch.length === 0, mismatch.join(', '))

const changedOrigin = baseKeys.filter((k) => !k.includes('@') && after[k] !== base[k])
check('未登录桶原件未被修改', changedOrigin.length === 0, changedOrigin.join(', '))

// ── 6) 切到账号作用域后，业务代码读到的数字必须一致 ────────────
const scoped = await evaluate(`(() => {
  __MIG.setScope('${TEST_UID}')
  return {
    scope: __MIG.currentScope(),
    statsKey: __MIG.scopedKey('guaq.stats'),
    biz: ${BIZ},
  }
})()`)
check(
  'scopedKey 正确映射到 @uid',
  scoped.statsKey === `guaq.stats@${TEST_UID}` && scoped.scope === TEST_UID,
  `${scoped.scope} / ${scoped.statsKey}`,
)
for (const [label, key] of [
  ['今日时长', 'todaySec'],
  ['历史天数', 'days'],
  ['累计播放次数', 'totalPlays'],
  ['累计收听秒数', 'totalSec'],
  ['收藏', 'favorites'],
  ['歌单', 'playlists'],
  ['播放队列', 'queue'],
]) {
  check(
    `账号态读到${label}`,
    scoped.biz[key] === bizLocal[key],
    `${scoped.biz[key]} vs ${bizLocal[key]}`,
  )
}

// ── 7) 幂等与串号防护 ─────────────────────────────────────────
check('重复登录同账号不重复拷贝', (await evaluate(`__MIG.claimLocalData('${TEST_UID}')`)) === 0)
const otherCopied = await evaluate(`__MIG.claimLocalData('${OTHER_UID}')`)
const afterOther = await evaluate(SNAP)
const otherKeys = Object.keys(afterOther).filter((k) => k.includes(`@${OTHER_UID}`))
check(
  '换账号不会把上一个人的数据带过去',
  otherCopied === 0 && otherKeys.length === 0,
  `${otherCopied} / ${otherKeys.length}`,
)

// ── 8) 退出登录后原件仍在 ─────────────────────────────────────
const signedOut = await evaluate(`(() => {
  __MIG.setScope(null)
  return { scope: __MIG.currentScope(), biz: ${BIZ} }
})()`)
check('退出登录回到未登录桶', signedOut.scope === 'local', signedOut.scope)
check(
  '退出登录后原数据完整可读',
  signedOut.biz.days === bizLocal.days &&
    signedOut.biz.favorites === bizLocal.favorites &&
    signedOut.biz.playlists === bizLocal.playlists &&
    signedOut.biz.totalSec === bizLocal.totalSec,
  JSON.stringify(signedOut.biz),
)

// ── 9) 清理并逐字节比对基线 ───────────────────────────────────
const removed = await evaluate(`(() => {
  const doomed = []
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i)
    if (k && (k.endsWith('@${TEST_UID}') || k.endsWith('@${OTHER_UID}'))) doomed.push(k)
  }
  doomed.forEach((k) => localStorage.removeItem(k))
  localStorage.removeItem('guaq.scope')
  localStorage.removeItem('guaq.scope.claimed')
  return doomed.length
})()`)
await sleep(1500)
const cleaned = await evaluate(SNAP)
const skip = (k) => k === 'guaq.scope' || k === 'guaq.scope.claimed'
const cleanKeys = Object.keys(cleaned).filter((k) => !skip(k))
const baseOnly = baseKeys.filter((k) => !skip(k))
const extra = cleanKeys.filter((k) => !baseOnly.includes(k))
const lost = baseOnly.filter((k) => !cleanKeys.includes(k))
const diffVal = baseOnly.filter((k) => cleaned[k] !== base[k])
check(
  '清理后数据与基线完全一致（无残留/无丢失/无改值）',
  extra.length === 0 && lost.length === 0 && diffVal.length === 0,
  `清理 ${removed} 个测试 key；多余=${extra.length} 丢失=${lost.length} 改值=${diffVal.length}`,
)

// ── 10) 汇总 ──────────────────────────────────────────────────
const failed = results.filter((r) => !r.ok)
console.log(`\n${'-'.repeat(58)}`)
console.log(
  `共 ${results.length} 项断言，通过 ${results.length - failed.length}，失败 ${failed.length}`,
)
if (failed.length)
  for (const f of failed) console.log(`  · ${f.name}${f.detail ? ` (${f.detail})` : ''}`)
await writeFile(
  path.join(WORK, 'result.json'),
  JSON.stringify(
    { at: new Date().toISOString(), base: bizLocal, keyCount: baseKeys.length, results },
    null,
    2,
  ),
  'utf8',
)
console.log(`报告：${path.join(WORK, 'result.json')}`)

try {
  ws?.close()
  app?.kill()
} catch {
  /* 已退出 */
}
process.exit(failed.length ? 1 : 0)
