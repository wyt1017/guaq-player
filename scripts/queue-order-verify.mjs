// 队列拖拽排序的纯逻辑自检（约 1 秒，零网络、零音频、零 DOM）。
//
//   node scripts/queue-order-verify.mjs     或    npm run queue:verify
//
// 为什么需要它：拖拽排序的失效大多是静默的 ——
//   ① 拖到自身上/目标行刚被自动跳歌删掉时，把歌复制或丢进队尾；
//   ② 正在播放的歌被排序动作换掉（用户听感就是「拖一下怎么切歌了」）；
//   ③ 随机模式 shuffleOrder 存的是下标，队列一动就指向别的歌，下一曲开始乱跳。
// 这里用合成队列把「数组结果」和「洗牌序列对应的歌不变」量化成断言。
// 实现方式与 stats:verify 一致：用项目自带 esbuild 打包真实模块再 import，
// 不复制逻辑，保证测的和跑的是同一份。
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = process.cwd()
const dir = path.join(root, 'logs', '.queue-order-verify')
const outfile = path.join(dir, 'queueOrder.mjs')
await mkdir(dir, { recursive: true })

await build({
  entryPoints: [path.join(root, 'src/hooks/player/queueOrder.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile,
  logLevel: 'error',
})

const { moveSong, remapShuffleOrder } = await import(pathToFileURL(outfile).href)

const songs = [
  { id: 1, name: 'A', artists: 'a' },
  { id: 2, name: 'B', artists: 'b' },
  { id: 3, name: 'C', artists: 'c' },
  { id: 4, name: 'D', artists: 'd' },
]
const K = (id) => `netease:${id}`
const names = (q) => q.map((s) => s.name).join('')
const keys = (q) => q.map((s) => `${s.source ?? 'netease'}:${s.id}`).join(',')

let pass = 0
const check = (name, fn) => {
  try {
    fn()
    pass++
    console.log(`  ok  ${name}`)
  } catch (e) {
    console.error(`FAIL  ${name}`)
    console.error(String(e).split('\n').slice(0, 8).join('\n'))
    process.exitCode = 1
  }
}

// ── 基本移动：前插 / 后插 / 队尾 ────────────────────────────────────
check('B 移到 D 之前（向下拖）', () => {
  const r = moveSong(songs, K(2), K(4))
  assert.equal(names(r.queue), 'ACBD')
  assert.equal(r.from, 1)
  assert.equal(r.to, 2)
  assert.equal(names(songs), 'ABCD', '原数组不得被就地修改')
})

check('D 移到 B 之前（向上拖）', () => {
  const r = moveSong(songs, K(4), K(2))
  assert.equal(names(r.queue), 'ADBC')
  assert.equal(r.from, 3)
  assert.equal(r.to, 1)
})

check('A 移到队尾（beforeKey=null）', () => {
  const r = moveSong(songs, K(1), null)
  assert.equal(names(r.queue), 'BCDA')
  assert.equal(r.to, 3)
})

check('A 放在 B 之前是原位，按无操作处理', () => {
  assert.equal(moveSong(songs, K(1), K(2)), null)
})

check('D 放到队尾是原位，按无操作处理', () => {
  assert.equal(moveSong(songs, K(4), null), null)
})

check('拖到自身上（前/后）都不复制也不丢歌', () => {
  assert.equal(moveSong(songs, K(2), K(2)), null)
  assert.equal(moveSong(songs, K(2), K(3)), null)
})

// ── 异常目标：不兜底到队尾 ─────────────────────────────────────────
check('目标曲已不在队列时拒绝移动', () => {
  assert.equal(moveSong(songs, K(2), 'netease:missing'), null)
  assert.equal(moveSong(songs, 'netease:missing', K(2)), null)
  assert.equal(names(songs), 'ABCD')
})

// ── 当前曲不受影响：排序只换位置，不换身份 ─────────────────────────
check('拖动当前曲后，当前曲身份不变且只出现一次', () => {
  const r = moveSong(songs, K(2), null)
  assert.equal(r.queue.filter((s) => s.id === 2).length, 1)
  assert.equal(r.queue.find((s) => s.id === 2)?.name, 'B')
})

// ── 洗牌序重映射：随机模式下一曲必须还是原来那首 ──────────────────
check('向下移动时洗牌序列对应的歌曲不变', () => {
  const order = [0, 2, 1, 3] // A C B D
  const r = moveSong(songs, K(2), K(4)) // A C B D
  const remapped = remapShuffleOrder(order, r.from, r.to)
  const before = order.map((i) => songs[i].name).join('')
  const after = remapped.map((i) => r.queue[i].name).join('')
  assert.equal(after, before)
})

check('向上移动时洗牌序列对应的歌曲不变', () => {
  const order = [3, 1, 0, 2] // D B A C
  const r = moveSong(songs, K(4), K(2)) // A D B C
  const remapped = remapShuffleOrder(order, r.from, r.to)
  const before = order.map((i) => songs[i].name).join('')
  const after = remapped.map((i) => r.queue[i].name).join('')
  assert.equal(after, before)
})

check('移动到队尾时洗牌序仍是原序列', () => {
  const order = [2, 0, 3, 1] // C A D B
  const r = moveSong(songs, K(1), null) // B C D A
  const remapped = remapShuffleOrder(order, r.from, r.to)
  const before = order.map((i) => songs[i].name).join('')
  const after = remapped.map((i) => r.queue[i].name).join('')
  assert.equal(after, before)
})

check('重映射结果始终是 0..n-1 的排列', () => {
  for (const [key, beforeKey] of [
    [K(1), K(3)],
    [K(3), K(1)],
    [K(2), null],
    [K(4), K(1)],
  ]) {
    const r = moveSong(songs, key, beforeKey)
    if (!r) continue
    const remapped = remapShuffleOrder([0, 1, 2, 3], r.from, r.to)
    assert.deepEqual(
      [...remapped].sort((a, b) => a - b),
      [0, 1, 2, 3],
    )
  }
})

check('队列里同时存在不同平台的同 id 歌时，按主键只移动目标那首', () => {
  const mixed = [
    { id: 7, name: 'N', artists: 'n', source: 'netease' },
    { id: 7, name: 'T', artists: 't', source: 'tencent' },
    { id: 9, name: 'X', artists: 'x' },
  ]
  // 只移动网易云那条，腾讯云的同 id 歌必须留在原位
  const r = moveSong(mixed, 'netease:7', K(9))
  assert.equal(r.queue.map((s) => s.name).join(''), 'TNX')
  assert.equal(keys(r.queue), 'tencent:7,netease:7,netease:9')
  // 腾讯那条向后挪一格本来就在原位，按无操作处理（不能误动网易云那条）
  assert.equal(moveSong(mixed, 'tencent:7', K(9)), null)
})

console.log(`\n${pass} 项通过`)
