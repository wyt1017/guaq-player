// 账号作用域「再次认领」合并逻辑自检（数据丢失审计 R-02，零网络、零真实存储）。
//
//   node scripts/claim-merge-verify.mjs
//
// 用 mock localStorage + esbuild 打真实源码，验证：
//   · 首次认领仍逐字节复制、不删本地桶；
//   · 同一账号再次认领只做「只增不减」合并（收藏/歌单并集、统计按天按曲取大、
//     队列仅在账号桶为空时复制、其余只补缺失），无变化返回 0 且不写盘；
//   · 换账号仍返回 0、不生成 @other 键；
//   · 损坏/形状异常的源或目标不被覆盖，合并保持幂等。
import assert from 'node:assert/strict'
import { mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = process.cwd()
const dir = path.join(root, 'logs', '.claim-verify')
const outfile = path.join(dir, 'accountScope.mjs')

const mem = new Map()
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => {
    mem.set(k, String(v))
  },
  removeItem: (k) => {
    mem.delete(k)
  },
  key: (i) => [...mem.keys()][i] ?? null,
  get length() {
    return mem.size
  },
}

let S = null
let pass = 0
let fail = 0
const check = (name, fn) => {
  try {
    fn()
    pass++
    console.log(`  ok  ${name}`)
  } catch (e) {
    fail++
    console.error(`FAIL  ${name}`)
    console.error(String(e).split('\n').slice(0, 10).join('\n'))
  }
}

const read = (k) => mem.get(k) ?? null
const writeJson = (k, v) => mem.set(k, JSON.stringify(v))
const readJson = (k) => JSON.parse(mem.get(k))
const snapshot = () => new Map(mem)
const arr = (hour, value) => {
  const a = new Array(24).fill(0)
  a[hour] = value
  return a
}

const SONG1 = { id: 1, name: '晴天', artists: '周杰伦', source: 'netease', duration: 269 }
const SONG2 = { id: 2, name: '十年', artists: '陈奕迅', source: 'netease' }
const SONG3 = { id: 3, name: '稻香', artists: '周杰伦', source: 'netease' }
const SONG4 = { id: 'abc', name: '孤勇者', artists: '陈奕迅', source: 'tencent' }

function reset() {
  mem.clear()
}

function buildFresh() {
  reset()
  // 未登录桶：老用户升级前的数据
  writeJson('guaq.favorites', [SONG1])
  writeJson('guaq.playlists', [{ id: 'pl_1', name: '常听', songs: [SONG1] }])
  writeJson('guaq.stats', {
    days: {
      '2026-12-10': { 'netease:1': { plays: 2, starts: 2, seconds: 200 } },
      '2026-12-11': { 'netease:2': { plays: 1, seconds: 120 } },
    },
    total: {
      'netease:1': {
        key: 'netease:1',
        name: '晴天',
        artist: '周杰伦',
        plays: 2,
        starts: 2,
        seconds: 200,
        duration: 269,
      },
      'netease:2': { key: 'netease:2', name: '十年', artist: '陈奕迅', plays: 1, seconds: 120 },
    },
    hours: { '2026-12-10': arr(9, 200), '2026-12-11': arr(21, 120) },
  })
  writeJson('guaq.queue', [SONG1])
  mem.set('guaq.mode', 'order')
  mem.set('guaq.volume', '0.8')
  writeJson('guaq.appearance', { theme: 'dark' })
  mem.set('guaq.scope', 'local')
}

try {
  await mkdir(dir, { recursive: true })
  await build({
    entryPoints: [path.join(root, 'src/lib/accountScope.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile,
    logLevel: 'error',
  })
  S = await import(pathToFileURL(outfile).href)

  // ── 1) 首次认领：沿用旧行为 ────────────────────────────────────────
  buildFresh()
  const localBefore = snapshot()
  const first = S.claimLocalData('A')
  const claimable = [...localBefore.keys()].filter(
    (k) =>
      k.startsWith('guaq.') &&
      !k.includes('@') &&
      !['guaq.scope', 'guaq.scope.claimed'].includes(k),
  )
  check('首次认领复制全部未登录业务 key', () => assert.equal(first, claimable.length))
  check('首次认领副本逐字节一致', () => {
    for (const k of claimable) assert.equal(read(`${k}@A`), localBefore.get(k), k)
  })
  check('首次认领不删除/修改本地桶', () => {
    for (const [k, v] of localBefore) assert.equal(read(k), v, k)
  })
  check('认领标记记录 uid', () => assert.equal(read('guaq.scope.claimed'), 'A'))

  // ── 2) 无新数据时再次认领：返回 0 且零改写（幂等）──────────────────
  const afterFirst = snapshot()
  check('无变化时再次认领同账号返回 0', () => assert.equal(S.claimLocalData('A'), 0))
  check('无变化时再次认领不改写任何 key', () => {
    for (const [k, v] of afterFirst) assert.equal(read(k), v, k)
  })

  // ── 3) 模拟退出后未登录桶新增 + 账号桶也有独立新增 ─────────────────
  // 本地桶（退出登录期间写进来；它保留着首次认领时的旧快照）
  writeJson('guaq.favorites', [SONG1, SONG2])
  writeJson('guaq.playlists', [
    { id: 'pl_1', name: '常听', songs: [SONG1, SONG2] },
    { id: 'pl_local', name: '本地新单', songs: [SONG3] },
  ])
  writeJson('guaq.stats', {
    days: {
      '2026-12-10': { 'netease:1': { plays: 2, starts: 2, seconds: 300 } },
      '2026-12-11': { 'netease:2': { plays: 1, starts: 3, seconds: 120 } },
      '2026-12-12': { 'netease:3': { plays: 1, starts: 1, seconds: 60 } },
    },
    total: {
      'netease:1': {
        key: 'netease:1',
        name: '晴天',
        artist: '周杰伦',
        plays: 2,
        starts: 2,
        seconds: 300,
        duration: 269,
      },
      'netease:2': {
        key: 'netease:2',
        name: '十年',
        artist: '陈奕迅',
        plays: 1,
        starts: 3,
        seconds: 120,
      },
      'netease:3': {
        key: 'netease:3',
        name: '稻香',
        artist: '周杰伦',
        plays: 1,
        starts: 1,
        seconds: 60,
      },
    },
    hours: { '2026-12-10': arr(9, 300), '2026-12-11': arr(21, 120), '2026-12-12': arr(8, 60) },
  })
  writeJson('guaq.queue', [SONG2, SONG3])
  mem.set('guaq.mode', 'repeat')
  mem.set('guaq.volume', '0.33')
  writeJson('guaq.appearance', { theme: 'light' })

  // 账号桶（登录期间独立产生的新增）
  writeJson('guaq.favorites@A', [SONG1, SONG4])
  writeJson('guaq.playlists@A', [
    { id: 'pl_1', name: '常听', songs: [SONG1, SONG4] },
    { id: 'pl_account', name: '账号新单', songs: [SONG4] },
  ])
  writeJson('guaq.stats@A', {
    days: {
      '2026-12-10': { 'netease:1': { plays: 3, starts: 4, seconds: 250 } },
      '2026-12-11': { 'netease:2': { plays: 1, seconds: 120 } },
      '2026-12-13': { 'tencent:abc': { plays: 1, starts: 1, seconds: 90 } },
    },
    total: {
      'netease:1': {
        key: 'netease:1',
        name: '晴天',
        artist: '周杰伦',
        plays: 3,
        starts: 4,
        seconds: 250,
        duration: 269,
      },
      'netease:2': { key: 'netease:2', name: '十年', artist: '陈奕迅', plays: 1, seconds: 120 },
      'tencent:abc': {
        key: 'tencent:abc',
        name: '孤勇者',
        artist: '陈奕迅',
        plays: 1,
        starts: 1,
        seconds: 90,
      },
    },
    hours: {
      '2026-12-10': arr(9, 250),
      '2026-12-11': arr(21, 120),
      '2026-12-13': arr(10, 90),
    },
  })
  writeJson('guaq.queue@A', []) // 账号桶队列为空：应接受本地桶队列
  mem.set('guaq.mode@A', 'order') // 偏好/标量：再次认领不得覆盖
  mem.delete('guaq.volume@A') // 目标缺失：应补进来
  writeJson('guaq.appearance@A', { theme: 'dark' })

  const localDuringReclaim = new Map([...mem].filter(([k]) => !k.includes('@')))
  const changed = S.claimLocalData('A')
  check('再次认领返回发生变更的 key 数', () => assert.equal(changed, 5)) // fav/playlists/stats/queue/volume

  check('收藏取并集：账号条目在前，本地新歌追加', () => {
    assert.deepEqual(readJson('guaq.favorites@A'), [SONG1, SONG4, SONG2])
  })
  check('歌单同 id 合并歌曲 + 本地新歌单补入', () => {
    const pls = readJson('guaq.playlists@A')
    assert.deepEqual(
      pls.map((p) => p.id),
      ['pl_1', 'pl_account', 'pl_local'],
    )
    assert.deepEqual(pls[0].songs, [SONG1, SONG4, SONG2])
    assert.deepEqual(pls[1].songs, [SONG4])
    assert.deepEqual(pls[2].songs, [SONG3])
  })
  check('统计按天/按曲逐字段取大且并集（不丢任一边新增）', () => {
    const st = readJson('guaq.stats@A')
    assert.deepEqual(st.days['2026-12-10']['netease:1'], { plays: 3, starts: 4, seconds: 300 })
    assert.deepEqual(st.days['2026-12-11']['netease:2'], { plays: 1, starts: 3, seconds: 120 })
    assert.deepEqual(st.days['2026-12-12']['netease:3'], { plays: 1, starts: 1, seconds: 60 })
    assert.deepEqual(st.days['2026-12-13']['tencent:abc'], { plays: 1, starts: 1, seconds: 90 })
    assert.equal(st.total['netease:1'].seconds, 300)
    assert.equal(st.total['netease:1'].plays, 3)
    assert.equal(st.total['netease:1'].starts, 4)
    assert.equal(st.total['netease:2'].starts, 3)
    assert.equal(st.total['netease:3'].seconds, 60)
    assert.equal(st.total['tencent:abc'].seconds, 90)
    assert.equal(st.hours['2026-12-10'][9], 300)
    assert.equal(st.hours['2026-12-12'][8], 60)
  })
  check('队列：账号桶为空时复制本地桶', () => {
    assert.deepEqual(readJson('guaq.queue@A'), [SONG2, SONG3])
  })
  check('缺失的偏好 key 被补入，已存在的标量/偏好不被覆盖', () => {
    assert.equal(read('guaq.volume@A'), '0.33')
    assert.equal(read('guaq.mode@A'), 'order')
    assert.deepEqual(readJson('guaq.appearance@A'), { theme: 'dark' })
  })
  check('再次认领不修改本地桶', () => {
    for (const [k, v] of localDuringReclaim) assert.equal(read(k), v, k)
  })

  // ── 4) 幂等 + 队列不合并 + 换账号仍隔离 ─────────────────────────────
  const afterMerge = snapshot()
  check('合并后再次认领返回 0', () => assert.equal(S.claimLocalData('A'), 0))
  check('合并后再次认领不改写任何 key', () => {
    for (const [k, v] of afterMerge) assert.equal(read(k), v, k)
  })

  writeJson('guaq.queue@A', [SONG4])
  writeJson('guaq.queue', [SONG1])
  check('队列非空时再次认领保持账号桶队列不变', () => {
    const n = S.claimLocalData('A')
    assert.equal(n, 0)
    assert.deepEqual(readJson('guaq.queue@A'), [SONG4])
  })

  check('换账号（不同 uid）仍返回 0 且不产生 @B 键', () => {
    assert.equal(S.claimLocalData('B'), 0)
    assert.equal([...mem.keys()].filter((k) => k.includes('@B')).length, 0)
  })

  // ── 5) cloudBase 基线不能直接取 max 叠到合并后的逐曲合计上（防重复计数）──
  reset()
  mem.set('guaq.scope.claimed', 'A')
  writeJson('guaq.stats@A', {
    days: { '2026-12-10': { 'netease:1': { plays: 1, starts: 1, seconds: 100 } } },
    total: {
      'netease:1': {
        key: 'netease:1',
        name: '晴天',
        artist: '周杰伦',
        plays: 1,
        starts: 1,
        seconds: 100,
      },
    },
    hours: { '2026-12-10': arr(9, 100) },
    cloudBase: { '2026-12-10': { seconds: 50, plays: 1, songs: 0 } },
  })
  writeJson('guaq.stats', {
    days: { '2026-12-10': { 'netease:1': { plays: 1, starts: 1, seconds: 120 } } },
    total: {
      'netease:1': {
        key: 'netease:1',
        name: '晴天',
        artist: '周杰伦',
        plays: 1,
        starts: 1,
        seconds: 120,
      },
    },
    hours: { '2026-12-10': arr(9, 120) },
  })
  check('cloudBase 按合并后逐曲合计折算（150s 而非 170s）', () => {
    assert.equal(S.claimLocalData('A'), 1)
    const st = readJson('guaq.stats@A')
    assert.equal(st.days['2026-12-10']['netease:1'].seconds, 120)
    assert.deepEqual(st.cloudBase['2026-12-10'], { seconds: 30, plays: 1, songs: 0 })
    // 合并后日级总量 = 逐曲 120 + 基线 30 = 150（= max(账号 150, 本地 120)）
    assert.equal(120 + st.cloudBase['2026-12-10'].seconds, 150)
    // 幂等
    assert.equal(S.claimLocalData('A'), 0)
  })

  // ── 6) 损坏/形状异常数据：不覆盖账号桶 ─────────────────────────────
  reset()
  mem.set('guaq.scope.claimed', 'A')
  writeJson('guaq.favorites@A', [SONG1])
  mem.set('guaq.favorites', '{bad json')
  writeJson('guaq.playlists@A', [{ id: 'pl_1', name: '常听', songs: [SONG1] }])
  writeJson('guaq.playlists', { not: 'an array' })
  writeJson('guaq.stats@A', {
    days: { '2026-12-10': { 'netease:1': { plays: 1, starts: 1, seconds: 100 } } },
    total: {
      'netease:1': {
        key: 'netease:1',
        name: '晴天',
        artist: '周杰伦',
        plays: 1,
        starts: 1,
        seconds: 100,
      },
    },
    hours: { '2026-12-10': arr(9, 100) },
  })
  writeJson('guaq.stats', ['not', 'a', 'store'])
  check('损坏的本地源不会覆盖账号桶', () => {
    assert.equal(S.claimLocalData('A'), 0)
    assert.deepEqual(readJson('guaq.favorites@A'), [SONG1])
    assert.deepEqual(readJson('guaq.playlists@A'), [{ id: 'pl_1', name: '常听', songs: [SONG1] }])
    assert.equal(readJson('guaq.stats@A').days['2026-12-10']['netease:1'].seconds, 100)
  })
} finally {
  await rm(dir, { recursive: true, force: true })
}

console.log(`\n通过 ${pass} 项，失败 ${fail} 项`)
if (fail > 0) process.exitCode = 1
