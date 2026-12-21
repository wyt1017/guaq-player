// 云端上报节流自检（约 1 秒，零网络、零 Electron）。
//
//   node scripts/sync-throttle-verify.mjs     或    npm run sync:verify
//
// 为什么需要它：节流阈值决定「一个月花 690 点还是 4800 点」，而它错了**不会报错**，
// 只会默默多发请求 —— 你在后台看到数据挺新鲜，账单却在涨。这类回归只能靠断言钉住。
//
// 实现方式同 update-verify：用项目自带的 esbuild 把 src/lib/cloudSyncThrottle.ts
// 打成临时 ESM 再 import，直接跑真实代码路径（不复制逻辑）。
import assert from 'node:assert/strict'
import { mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = process.cwd()
const dir = path.join(root, 'logs', '.sync-verify')
const outfile = path.join(dir, 'cloudSyncThrottle.mjs')
await mkdir(dir, { recursive: true })

await build({
  entryPoints: [path.join(root, 'src/lib/cloudSyncThrottle.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  outfile,
  logLevel: 'silent',
})

const {
  DAY_MS,
  SYNC_INTERVAL_DAYS,
  SYNC_WINDOW_DAYS,
  FIRST_SYNC_DAYS,
  MAX_SYNC_WINDOW_DAYS,
  isFirstSync,
  shouldAutoSync,
  syncWindowDays,
} = await import(pathToFileURL(outfile).href)

let pass = 0
const failures = []

function check(name, fn) {
  try {
    fn()
    pass++
  } catch (e) {
    failures.push(`${name}: ${e.message}`)
  }
}

/** 固定基准时间，避免测试依赖真实时钟 */
const NOW = Date.UTC(2026, 10, 30, 12, 0, 0)

console.log('GUAQ 云端上报节流自检')
console.log('='.repeat(70))

// ── 1) 首次判定（决定新用户注册后多久能被后台看见）──
console.log('\n1) 首次判定')
check('0 是首次', () => assert.equal(isFirstSync(0), true))
check('NaN 当首次（坏值不能让数据永远上不了云）', () => assert.equal(isFirstSync(NaN), true))
check('负数当首次', () => assert.equal(isFirstSync(-1), true))
check('有效时间戳不是首次', () => assert.equal(isFirstSync(NOW), false))

// ── 2) 触发判定（核心：这条错了就是烧钱）──
console.log('2) 触发判定')
check('首次一定要发', () => assert.equal(shouldAutoSync(0, NOW), true))
check(`距上次 ${SYNC_INTERVAL_DAYS} 天：发`, () =>
  assert.equal(shouldAutoSync(NOW - SYNC_INTERVAL_DAYS * DAY_MS, NOW), true),
)
check('差 1 毫秒不满窗口：不发', () =>
  assert.equal(shouldAutoSync(NOW - SYNC_INTERVAL_DAYS * DAY_MS + 1, NOW), false),
)
check('刚同步过：不发', () => assert.equal(shouldAutoSync(NOW - 1000, NOW), false))
check('第 6 天：不发（关键回归点）', () =>
  assert.equal(shouldAutoSync(NOW - 6 * DAY_MS, NOW), false),
)
check('last 在未来（时钟回拨）：不发，不能无限刷', () =>
  assert.equal(shouldAutoSync(NOW + 5 * DAY_MS, NOW), false),
)

// ── 3) 批量窗口（一次 POST 要带几天）──
console.log('3) 批量窗口')
check('首次补 180 天', () => assert.equal(syncWindowDays(0, NOW), FIRST_SYNC_DAYS))
check('首次仍 180（脏值/负数同样按首次）', () => {
  assert.equal(syncWindowDays(NaN, NOW), 180)
  assert.equal(syncWindowDays(-1, NOW), 180)
})
check('满 7 天间隔：窗口 = 节流 + 1', () =>
  assert.equal(syncWindowDays(NOW - SYNC_INTERVAL_DAYS * DAY_MS, NOW), SYNC_WINDOW_DAYS),
)
check('窗口 = 节流 + 1（保证不漏边界那天）', () =>
  assert.equal(SYNC_WINDOW_DAYS, SYNC_INTERVAL_DAYS + 1),
)
check('间隔 30 天 → 窗口 31（按实际间隔扩窗）', () =>
  assert.equal(syncWindowDays(NOW - 30 * DAY_MS, NOW), 31),
)
check('间隔 1 天 → 窗口 2', () => assert.equal(syncWindowDays(NOW - DAY_MS, NOW), 2))
check('同一天（间隔 0）→ 下限 1 天', () => assert.equal(syncWindowDays(NOW, NOW), 1))
check('时钟回拨（last 在未来）→ 下限 1 天', () =>
  assert.equal(syncWindowDays(NOW + 5 * DAY_MS, NOW), 1),
)
check('间隔 400 天 → 上限 180 天', () => {
  assert.equal(syncWindowDays(NOW - 400 * DAY_MS, NOW), MAX_SYNC_WINDOW_DAYS)
  assert.equal(MAX_SYNC_WINDOW_DAYS, 180)
})

// ── 4) 成本推演（把「省钱」变成可断言的数量）──
console.log('4) 成本推演（5 个用户 / 30 天）')
check('每人每月唤醒 ≤ 6 次', () => {
  let wakes = 0
  let last = 0 // 首次
  for (let d = 0; d < 30; d++) {
    const now = NOW + d * DAY_MS
    if (shouldAutoSync(last, now)) {
      wakes++
      last = now
    }
  }
  assert.ok(wakes <= 6, `30 天内唤醒了 ${wakes} 次，超过 6 次`)
})
check('5 人月耗 < 1200 点（按 32 点/次）', () => {
  let wakes = 0
  let last = 0
  for (let d = 0; d < 30; d++) {
    const now = NOW + d * DAY_MS
    if (shouldAutoSync(last, now)) {
      wakes++
      last = now
    }
  }
  const points = wakes * 5 * 32
  assert.ok(points < 1200, `5 人月耗 ${points} 点，超过 1200`)
})

// ── 5) 资料行失败语义（useCloudSync.syncNow）──
// 日数据成功即算同步成功并写 lastSync；pushProfile 抛错或返回 {ok:false} 只记录、不提示；
// 日数据失败仍不写 lastSync、不调用资料行。用 esbuild 把真实 hook 打包，仅 mock 外部依赖。
console.log('5) 资料行失败语义')

const hookOutfile = path.join(dir, 'useCloudSync.mjs')
const hookPlugin = {
  name: 'mock-deps',
  setup(b) {
    const mocks = {
      react: `
        export function useState(init) {
          let v = typeof init === 'function' ? init() : init
          globalThis.__hookState = v
          const set = (n) => {
            v = typeof n === 'function' ? n(v) : n
            globalThis.__hookState = v
          }
          return [v, set]
        }
        export function useRef(v) { return { current: v } }
        export function useCallback(fn) { return fn }
        export function useEffect(fn) {
          if (globalThis.__collectEffects) globalThis.__effects.push(fn)
        }
      `,
      'lib/cloud': `export function cloudBridge() { return globalThis.__bridge }`,
      'lib/playStats': `
        export function getAllDailyRows(limit) {
          globalThis.__lastWindow = limit
          return (globalThis.__rows ?? []).slice(-limit)
        }
        export function getTodayRow() { return globalThis.__todayRow ?? { day: '2026-12-01', seconds: 0, plays: 0, songs: 0, hours: {} } }
        export function mergeCloudDaily(rows) {
          globalThis.__mergeCalls = (globalThis.__mergeCalls ?? 0) + 1
          globalThis.__callOrder?.push('merge')
          return { changed: rows.length > 0, addedDays: rows.length, updatedDays: 0 }
        }
      `,
      'lib/accountScope': `
        export function scopedKey(k) { return k }
        export function currentScope() { return globalThis.__scope ?? 'u1' }
      `,
    }
    b.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'mock' }))
    b.onResolve({ filter: /^\.\.\/lib\/(cloud|playStats|accountScope)$/ }, (a) => ({
      path: 'lib/' + a.path.split('/').pop(),
      namespace: 'mock',
    }))
    b.onLoad({ filter: /.*/, namespace: 'mock' }, (a) => ({
      contents: mocks[a.path],
      loader: 'js',
    }))
  },
}

async function buildHook(outfile, dev = false) {
  await build({
    entryPoints: [path.join(root, 'src/hooks/useCloudSync.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node20',
    outfile,
    logLevel: 'silent',
    define: { 'import.meta.env.DEV': dev ? 'true' : 'false' },
    plugins: [hookPlugin],
  })
}

await buildHook(hookOutfile)

const { useCloudSync } = await import(pathToFileURL(hookOutfile).href)
const LAST_SYNC_KEY = 'guaq.cloud.lastSync'
const WATERMARK_KEY = 'guaq.cloud.watermark'

function installStorage() {
  const m = new Map()
  globalThis.localStorage = {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
  }
  return m
}

/** 跑一次真实 syncNow，收集返回值 / lastSync / 提示 / 日志 */
async function runSync({ lastSync = null, bridge, rows, watermark = null }) {
  const storage = installStorage()
  if (lastSync !== null) storage.set(LAST_SYNC_KEY, String(lastSync))
  if (watermark !== null) storage.set(WATERMARK_KEY, JSON.stringify(watermark))
  globalThis.__bridge = bridge
  globalThis.__rows = rows
  globalThis.__lastWindow = null
  globalThis.__hookState = null
  const warns = []
  const origWarn = console.warn
  const origDebug = console.debug
  console.warn = (...a) => warns.push(a.map(String).join(' '))
  console.debug = () => {}
  try {
    const hook = useCloudSync({ loggedIn: true })
    const res = await hook.syncNow()
    return {
      res,
      lastSync: storage.has(LAST_SYNC_KEY) ? Number(storage.get(LAST_SYNC_KEY)) : null,
      watermark: storage.has(WATERMARK_KEY) ? JSON.parse(storage.get(WATERMARK_KEY)) : null,
      warns,
      state: globalThis.__hookState,
      window: globalThis.__lastWindow,
    }
  } finally {
    console.warn = origWarn
    console.debug = origDebug
  }
}

const ROWS = [{ day: '2026-12-01', seconds: 60, plays: 1, songs: 1, hours: {} }]
const okBackfill = async () => ({ ok: true, status: 201, data: { uploaded: 1 } })

async function checkAsync(name, fn) {
  try {
    await fn()
    pass++
  } catch (e) {
    failures.push(`${name}: ${e.message}`)
  }
}

function deferred() {
  let resolve
  const promise = new Promise((r) => {
    resolve = r
  })
  return { promise, resolve }
}

const PULL_DAILY = {
  ok: true,
  status: 200,
  data: {
    profile: null,
    daily: [{ day: '2026-12-01', seconds: 60, plays: 1, songs: 1, hours: [] }],
    blob: null,
  },
}

await checkAsync('资料行抛错：日数据成功 → 写 lastSync、返回 ok、无错误提示', async () => {
  let profileCalled = 0
  const r = await runSync({
    lastSync: NOW - 30 * DAY_MS,
    rows: ROWS,
    bridge: {
      backfill: okBackfill,
      pushProfile: async () => {
        profileCalled++
        throw new Error('profile down')
      },
    },
  })
  assert.equal(r.res.ok, true)
  assert.equal(r.res.error, undefined)
  assert.equal(r.state.lastError, null)
  assert.equal(profileCalled, 1)
  assert.ok(r.lastSync !== null && r.lastSync > 0, 'lastSync 应已写入')
  assert.equal(r.warns.length, 1)
  assert.match(r.warns[0], /资料行/)
})

await checkAsync('资料行返回 ok:false：日数据成功 → 写 lastSync、返回 ok、无错误提示', async () => {
  const r = await runSync({
    lastSync: NOW - 30 * DAY_MS,
    rows: ROWS,
    bridge: {
      backfill: okBackfill,
      pushProfile: async () => ({ ok: false, status: 500, error: 'rls denied' }),
    },
  })
  assert.equal(r.res.ok, true)
  assert.equal(r.res.error, undefined)
  assert.equal(r.state.lastError, null)
  assert.ok(r.lastSync !== null && r.lastSync > 0, 'lastSync 应已写入')
  assert.equal(r.warns.length, 1)
  assert.match(r.warns[0], /资料行/)
})

await checkAsync('资料行正常：不产生告警日志', async () => {
  const r = await runSync({
    lastSync: NOW - 30 * DAY_MS,
    rows: ROWS,
    bridge: {
      backfill: okBackfill,
      pushProfile: async () => ({ ok: true, status: 200 }),
    },
  })
  assert.equal(r.res.ok, true)
  assert.equal(r.warns.length, 0)
  assert.ok(r.lastSync !== null && r.lastSync > 0)
})

await checkAsync('日数据失败：不写 lastSync、返回失败、不调用资料行', async () => {
  let profileCalled = 0
  const oldLastSync = NOW - 30 * DAY_MS
  const r = await runSync({
    lastSync: oldLastSync,
    rows: ROWS,
    bridge: {
      backfill: async () => ({ ok: false, status: 500, error: 'backfill boom' }),
      pushProfile: async () => {
        profileCalled++
        return { ok: true, status: 200 }
      },
    },
  })
  assert.equal(r.res.ok, false)
  assert.equal(r.res.error, 'backfill boom')
  assert.equal(r.state.lastError, 'backfill boom')
  assert.equal(r.lastSync, oldLastSync, '日数据失败不应改写 lastSync')
  assert.equal(r.watermark, null, '日数据失败不应写水位线')
  assert.equal(profileCalled, 0)
})

await checkAsync('日数据失败（首次，原本无 lastSync）：仍不写 lastSync', async () => {
  const r = await runSync({
    lastSync: null,
    rows: ROWS,
    bridge: {
      backfill: async () => ({ ok: false, status: 500, error: 'backfill boom' }),
      pushProfile: async () => ({ ok: true, status: 200 }),
    },
  })
  assert.equal(r.res.ok, false)
  assert.equal(r.lastSync, null)
})

await checkAsync('实际间隔 30 天 → 传给 getAllDailyRows 的窗口为 31', async () => {
  const r = await runSync({
    lastSync: Date.now() - 30 * DAY_MS,
    rows: ROWS,
    bridge: {
      backfill: okBackfill,
      pushProfile: async () => ({ ok: true, status: 200 }),
    },
  })
  assert.equal(r.res.ok, true)
  assert.equal(r.window, 31)
})

await checkAsync('已上报水位线：sync 成功记录窗口与覆盖日期范围', async () => {
  const rows = [
    { day: '2026-12-01', seconds: 60, plays: 1, songs: 1, hours: {} },
    { day: '2026-12-03', seconds: 90, plays: 2, songs: 1, hours: {} },
  ]
  const r = await runSync({
    lastSync: Date.now() - 30 * DAY_MS,
    rows,
    bridge: {
      backfill: okBackfill,
      pushProfile: async () => ({ ok: true, status: 200 }),
    },
  })
  assert.equal(r.res.ok, true)
  assert.ok(r.watermark, '水位线未写入')
  assert.equal(r.watermark.via, 'sync')
  assert.equal(r.watermark.windowDays, 31)
  assert.equal(r.watermark.days, 2)
  assert.equal(r.watermark.fromDay, '2026-12-01')
  assert.equal(r.watermark.toDay, '2026-12-03')
  assert.ok(r.watermark.at > 0)
})

await checkAsync('已上报水位线：无日数据时保留上次非空范围并标记 empty（不覆盖）', async () => {
  const prev = {
    at: 111,
    via: 'sync',
    windowDays: 31,
    days: 2,
    fromDay: '2026-12-01',
    toDay: '2026-12-03',
  }
  const r = await runSync({
    lastSync: NOW - 30 * DAY_MS,
    rows: [],
    watermark: prev,
    bridge: {
      backfill: okBackfill,
      pushProfile: async () => ({ ok: true, status: 200 }),
    },
  })
  assert.equal(r.res.ok, true)
  assert.ok(r.watermark)
  assert.equal(r.watermark.via, 'sync')
  assert.equal(r.watermark.days, 0)
  assert.equal(r.watermark.empty, true)
  assert.equal(r.watermark.fromDay, '2026-12-01', '无日数据不应覆盖上次最早日期')
  assert.equal(r.watermark.toDay, '2026-12-03', '无日数据不应覆盖上次最新日期')
  assert.ok(r.watermark.at > prev.at, '记录时间应更新为本次成功上报时间')
})

await checkAsync('已上报水位线：无日数据且此前无记录 → empty 标记、范围为 null', async () => {
  const r = await runSync({
    lastSync: NOW - 30 * DAY_MS,
    rows: [],
    bridge: {
      backfill: okBackfill,
      pushProfile: async () => ({ ok: true, status: 200 }),
    },
  })
  assert.equal(r.res.ok, true)
  assert.ok(r.watermark)
  assert.equal(r.watermark.days, 0)
  assert.equal(r.watermark.empty, true)
  assert.equal(r.watermark.fromDay, null)
  assert.equal(r.watermark.toDay, null)
})

await checkAsync('已上报水位线：手动 pushNow 成功记录窗口范围', async () => {
  const storage = installStorage()
  globalThis.__bridge = {
    pushDaily: async () => ({ ok: true, status: 200 }),
    backfill: okBackfill,
    pushProfile: async () => ({ ok: true, status: 200 }),
  }
  globalThis.__rows = []
  globalThis.__todayRow = { day: '2026-12-05', seconds: 30, plays: 1, songs: 1, hours: [] }
  const origDebug = console.debug
  console.debug = () => {}
  let res
  try {
    const hook = useCloudSync({ loggedIn: true })
    res = await hook.pushNow(true)
  } finally {
    console.debug = origDebug
  }
  assert.equal(res.ok, true)
  assert.equal(res.days, 1)
  const wm = JSON.parse(storage.get(WATERMARK_KEY))
  assert.equal(wm.via, 'push')
  assert.equal(wm.windowDays, 180, '无 lastSync 时按首次 180 天窗口计算')
  assert.equal(wm.days, 1)
  assert.equal(wm.fromDay, '2026-12-05')
  assert.equal(wm.toDay, '2026-12-05')
})

await checkAsync(
  '手动 pushNow：D1–D4 未上报时一次批量补全，再推进 lastSync（R-05 回归）',
  async () => {
    const storage = installStorage()
    const oldLastSync = Date.now() - 4.5 * DAY_MS
    storage.set(LAST_SYNC_KEY, String(oldLastSync))
    const rows = [
      { day: '2026-12-01', seconds: 10, plays: 1, songs: 1, hours: {} },
      { day: '2026-12-02', seconds: 20, plays: 1, songs: 1, hours: {} },
      { day: '2026-12-03', seconds: 30, plays: 1, songs: 1, hours: {} },
      { day: '2026-12-04', seconds: 40, plays: 1, songs: 1, hours: {} },
      { day: '2026-12-05', seconds: 50, plays: 1, songs: 1, hours: {} },
    ]
    let pushed = null
    let pushDailyCalled = 0
    globalThis.__bridge = {
      backfill: async (r) => {
        pushed = r
        return { ok: true, status: 201, data: { uploaded: r.length } }
      },
      pushDaily: async () => {
        pushDailyCalled++
        return { ok: true, status: 200 }
      },
      pushProfile: async () => ({ ok: true, status: 200 }),
    }
    globalThis.__rows = rows
    globalThis.__lastWindow = null
    const origDebug = console.debug
    console.debug = () => {}
    let res
    try {
      const hook = useCloudSync({ loggedIn: true })
      res = await hook.pushNow(true)
    } finally {
      console.debug = origDebug
    }
    assert.equal(res.ok, true)
    assert.equal(res.days, 5)
    assert.equal(pushDailyCalled, 0, '多天必须走一次批量接口')
    assert.deepEqual(pushed, rows, '窗口内旧活跃天必须全部上报，不能只报今天')
    assert.equal(globalThis.__lastWindow, 6, '窗口按距上次同步的实际间隔扩窗')
    const newLastSync = Number(storage.get(LAST_SYNC_KEY))
    assert.ok(newLastSync > oldLastSync, '成功后才推进 lastSync')
    const wm = JSON.parse(storage.get(WATERMARK_KEY))
    assert.equal(wm.via, 'push')
    assert.equal(wm.windowDays, 6)
    assert.equal(wm.days, 5)
    assert.equal(wm.fromDay, '2026-12-01')
    assert.equal(wm.toDay, '2026-12-05')
  },
)

await checkAsync('手动 pushNow：日数据失败不写 lastSync / 水位线，保留窗口供重试', async () => {
  const storage = installStorage()
  const oldLastSync = Date.now() - 4.5 * DAY_MS
  storage.set(LAST_SYNC_KEY, String(oldLastSync))
  globalThis.__rows = [
    { day: '2026-12-01', seconds: 10, plays: 1, songs: 1, hours: {} },
    { day: '2026-12-05', seconds: 50, plays: 1, songs: 1, hours: {} },
  ]
  globalThis.__bridge = {
    backfill: async () => ({ ok: false, status: 500, error: 'backfill boom' }),
    pushDaily: async () => ({ ok: true, status: 200 }),
    pushProfile: async () => ({ ok: true, status: 200 }),
  }
  const origDebug = console.debug
  console.debug = () => {}
  let res
  try {
    const hook = useCloudSync({ loggedIn: true })
    res = await hook.pushNow(true)
  } finally {
    console.debug = origDebug
  }
  assert.equal(res.ok, false)
  assert.equal(res.error, 'backfill boom')
  assert.equal(Number(storage.get(LAST_SYNC_KEY)), oldLastSync, '失败不得推进 lastSync')
  assert.equal(storage.get(WATERMARK_KEY), undefined, '失败不得写水位线')
})

await checkAsync('已上报水位线：手动 backfillNow 成功记录 180 天窗口', async () => {
  const storage = installStorage()
  globalThis.__bridge = {
    pushDaily: async () => ({ ok: true, status: 200 }),
    backfill: okBackfill,
    pushProfile: async () => ({ ok: true, status: 200 }),
  }
  globalThis.__rows = ROWS
  const origDebug = console.debug
  console.debug = () => {}
  try {
    const hook = useCloudSync({ loggedIn: true })
    const res = await hook.backfillNow()
    assert.equal(res.ok, true)
  } finally {
    console.debug = origDebug
  }
  const wm = JSON.parse(storage.get(WATERMARK_KEY))
  assert.equal(wm.via, 'backfill')
  assert.equal(wm.windowDays, 180)
  assert.equal(wm.days, 1)
  assert.equal(wm.fromDay, '2026-12-01')
  assert.equal(wm.toDay, '2026-12-01')
})

await checkAsync('登录后自动流程：先 pull+合并，再同步（避免首次同步覆盖云端大值）', async () => {
  installStorage()
  globalThis.__bridge = {
    pull: async () => {
      globalThis.__callOrder.push('pull')
      return {
        ok: true,
        status: 200,
        data: {
          profile: null,
          daily: [{ day: '2026-12-01', seconds: 60, plays: 1, songs: 1, hours: [] }],
          blob: null,
        },
      }
    },
    backfill: async () => {
      globalThis.__callOrder.push('backfill')
      return { ok: true, status: 201, data: { uploaded: 1 } }
    },
    pushProfile: async () => {
      globalThis.__callOrder.push('profile')
      return { ok: true, status: 200 }
    },
  }
  globalThis.__rows = ROWS
  globalThis.__mergeCalls = 0
  globalThis.__callOrder = []
  globalThis.__collectEffects = true
  globalThis.__effects = []
  const origDebug = console.debug
  console.debug = () => {}
  try {
    useCloudSync({ loggedIn: true })
    assert.equal(globalThis.__effects.length, 2, '应注册恢复 + 自动同步两个 effect')
    for (const fn of globalThis.__effects) fn()
    await new Promise((r) => setTimeout(r, 30))
  } finally {
    console.debug = origDebug
    globalThis.__collectEffects = false
  }
  assert.deepEqual(globalThis.__callOrder, ['pull', 'merge', 'backfill', 'profile'])
  assert.equal(globalThis.__mergeCalls, 1)
  assert.ok(Number(localStorage.getItem(LAST_SYNC_KEY)) > 0, '同步成功后应写 lastSync')
})

await checkAsync('自动同步 effect 重跑（收藏数变化）不会重复 pull/合并', async () => {
  installStorage()
  globalThis.__bridge = {
    pull: async () => {
      globalThis.__callOrder.push('pull')
      return {
        ok: true,
        status: 200,
        data: {
          profile: null,
          daily: [{ day: '2026-12-01', seconds: 60, plays: 1, songs: 1, hours: [] }],
          blob: null,
        },
      }
    },
    backfill: async () => {
      globalThis.__callOrder.push('backfill')
      return { ok: true, status: 201, data: { uploaded: 1 } }
    },
    pushProfile: async () => {
      globalThis.__callOrder.push('profile')
      return { ok: true, status: 200 }
    },
  }
  globalThis.__rows = ROWS
  globalThis.__mergeCalls = 0
  globalThis.__callOrder = []
  globalThis.__collectEffects = true
  globalThis.__effects = []
  const origDebug = console.debug
  console.debug = () => {}
  let wmAfterFirst = ''
  try {
    useCloudSync({ loggedIn: true })
    // 只跑一次恢复 effect，模拟登录后首次挂载
    globalThis.__effects[0]()
    // 自动同步 effect 跑两次：等价于收藏数变化导致 effect 重跑
    globalThis.__effects[1]()
    await new Promise((r) => setTimeout(r, 30))
    wmAfterFirst = localStorage.getItem(WATERMARK_KEY)
    assert.ok(wmAfterFirst, '首次同步后应写水位线')
    globalThis.__effects[1]()
    await new Promise((r) => setTimeout(r, 30))
  } finally {
    console.debug = origDebug
    globalThis.__collectEffects = false
  }
  assert.equal(globalThis.__mergeCalls, 1, '恢复不应被自动同步 effect 重跑连带重复')
  // 第二次 syncNow 被 7 天节流跳过，不会再发 backfill/profile，水位线也不变
  assert.deepEqual(globalThis.__callOrder, ['pull', 'merge', 'backfill', 'profile'])
  assert.equal(localStorage.getItem(WATERMARK_KEY), wmAfterFirst)
})

// ── 6) 恢复在途保护：上报入口必须等待 pull + 合并完成 ──
console.log('6) 恢复在途保护')

async function withGatedRestore(bridgeExtra, fn) {
  installStorage()
  globalThis.__scope = 'u1'
  const gate = deferred()
  const order = []
  globalThis.__callOrder = order
  globalThis.__bridge = {
    pull: async () => {
      order.push('pull')
      await gate.promise
      return PULL_DAILY
    },
    ...bridgeExtra(order),
  }
  globalThis.__mergeCalls = 0
  globalThis.__collectEffects = true
  globalThis.__effects = []
  const origDebug = console.debug
  console.debug = () => {}
  try {
    const hook = useCloudSync({ loggedIn: true })
    globalThis.__effects[0]() // 只触发恢复 effect（模拟登录后恢复在途）
    await fn({ hook, gate, order })
  } finally {
    console.debug = origDebug
    globalThis.__collectEffects = false
  }
}

await checkAsync('恢复在途：pushNow 等待 pull+合并后才上报（避免较小值覆盖云端）', async () => {
  globalThis.__todayRow = { day: '2026-12-01', seconds: 30, plays: 1, songs: 1, hours: [] }
  globalThis.__rows = ROWS
  await withGatedRestore(
    (order) => ({
      pushDaily: async () => {
        order.push('push')
        return { ok: true, status: 200 }
      },
    }),
    async ({ hook, gate, order }) => {
      const p = hook.pushNow(true)
      await new Promise((r) => setTimeout(r, 10))
      assert.deepEqual(order, ['pull'], '恢复未完成前不应上报')
      gate.resolve()
      const res = await p
      assert.equal(res.ok, true)
      assert.deepEqual(order, ['pull', 'merge', 'push'])
    },
  )
})

await checkAsync('恢复在途：backfillNow 等待 pull+合并后才回填', async () => {
  globalThis.__rows = ROWS
  await withGatedRestore(
    (order) => ({
      backfill: async () => {
        order.push('backfill')
        return { ok: true, status: 201, data: { uploaded: 1 } }
      },
    }),
    async ({ hook, gate, order }) => {
      const p = hook.backfillNow()
      await new Promise((r) => setTimeout(r, 10))
      assert.deepEqual(order, ['pull'], '恢复未完成前不应回填')
      gate.resolve()
      const res = await p
      assert.equal(res.ok, true)
      assert.deepEqual(order, ['pull', 'merge', 'backfill'])
    },
  )
})

await checkAsync('恢复在途：syncNow 等待 pull+合并后才批量上报', async () => {
  globalThis.__rows = ROWS
  await withGatedRestore(
    (order) => ({
      backfill: async () => {
        order.push('backfill')
        return { ok: true, status: 201, data: { uploaded: 1 } }
      },
      pushProfile: async () => {
        order.push('profile')
        return { ok: true, status: 200 }
      },
    }),
    async ({ hook, gate, order }) => {
      const p = hook.syncNow(true)
      await new Promise((r) => setTimeout(r, 10))
      assert.deepEqual(order, ['pull'], '恢复未完成前不应同步')
      gate.resolve()
      const res = await p
      assert.equal(res.ok, true)
      assert.deepEqual(order, ['pull', 'merge', 'backfill', 'profile'])
    },
  )
})

await checkAsync('恢复在途切换账号作用域：放弃合并，不写错仓', async () => {
  installStorage()
  globalThis.__scope = 'u1'
  const gate = deferred()
  globalThis.__bridge = {
    pull: async () => {
      await gate.promise
      return PULL_DAILY
    },
  }
  globalThis.__mergeCalls = 0
  globalThis.__callOrder = []
  globalThis.__collectEffects = true
  globalThis.__effects = []
  const origDebug = console.debug
  console.debug = () => {}
  try {
    useCloudSync({ loggedIn: true })
    globalThis.__effects[0]()
    globalThis.__scope = 'u2' // 模拟在途期间切账号（未来不 reload 的登出/切号）
    gate.resolve()
    await new Promise((r) => setTimeout(r, 20))
  } finally {
    console.debug = origDebug
    globalThis.__collectEffects = false
    globalThis.__scope = 'u1'
  }
  assert.equal(globalThis.__mergeCalls, 0, '作用域变化后不应合并')
})

// ── 7) 开发模式：恢复与 AUTO_PUSH 解耦 ──
console.log('7) 开发模式恢复链路')
const devOutfile = path.join(dir, 'useCloudSync.dev.mjs')
await buildHook(devOutfile, true)
installStorage() // 模块顶层读取 localStorage：先装好空存储（无 guaq.cloud.auto）
const { useCloudSync: useCloudSyncDev } = await import(pathToFileURL(devOutfile).href)

await checkAsync('开发模式（AUTO_PUSH 关闭）：登录恢复仍执行，自动上报不执行', async () => {
  installStorage()
  globalThis.__scope = 'u1'
  globalThis.__callOrder = []
  globalThis.__mergeCalls = 0
  globalThis.__bridge = {
    pull: async () => {
      globalThis.__callOrder.push('pull')
      return PULL_DAILY
    },
    backfill: async () => {
      globalThis.__callOrder.push('backfill')
      return { ok: true, status: 201, data: { uploaded: 1 } }
    },
    pushProfile: async () => {
      globalThis.__callOrder.push('profile')
      return { ok: true, status: 200 }
    },
  }
  globalThis.__rows = ROWS
  globalThis.__collectEffects = true
  globalThis.__effects = []
  const origDebug = console.debug
  console.debug = () => {}
  try {
    useCloudSyncDev({ loggedIn: true })
    assert.equal(globalThis.__effects.length, 2, '应注册恢复 + 自动同步两个 effect')
    for (const fn of globalThis.__effects) fn()
    await new Promise((r) => setTimeout(r, 30))
  } finally {
    console.debug = origDebug
    globalThis.__collectEffects = false
  }
  assert.deepEqual(globalThis.__callOrder, ['pull', 'merge'], '开发期应只恢复，不自动上报')
  assert.equal(globalThis.__mergeCalls, 1)
})

// ── 8) 收尾 ──
await rm(dir, { recursive: true, force: true })

console.log('\n' + '-'.repeat(70))
if (failures.length) {
  console.log(`✗ 失败 ${failures.length} 项（通过 ${pass} 项）`)
  for (const f of failures) console.log('  · ' + f)
  process.exit(1)
}
console.log(`✓ 全部通过（${pass} 项）`)
