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

// ── 5) 收尾 ──
await rm(dir, { recursive: true, force: true })

console.log('\n' + '-'.repeat(70))
if (failures.length) {
  console.log(`✗ 失败 ${failures.length} 项（通过 ${pass} 项）`)
  for (const f of failures) console.log('  · ' + f)
  process.exit(1)
}
console.log(`✓ 全部通过（${pass} 项）`)
