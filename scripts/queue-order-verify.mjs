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
import { mkdir, writeFile } from 'node:fs/promises'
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

// ── 数据层「下一首播放」同样要真跑 ───────────────────────────────────
// insertPlayNext 是本轮新增唯一带「摘除 + 插入 + 洗牌序重排」三件事的函数，
// 下标算错只会静默插错位置。这里把 queueStore 与 state 打进同一个 bundle，
// 保证两侧操作的是同一份 playerState（分两次 build 会各有一份状态，测了个寂寞）。
// localStorage 只需在调用时存在，故 import 前给一个最小桩。
globalThis.localStorage = {
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
  key: () => null,
  get length() {
    return 0
  },
}

const entryFile = path.join(dir, 'entry.ts')
await writeFile(
  entryFile,
  [
    `export { playerState } from ${JSON.stringify(path.join(root, 'src/hooks/player/state.ts'))}`,
    `export { insertPlayNext, addToQueue } from ${JSON.stringify(path.join(root, 'src/hooks/player/queueStore.ts'))}`,
  ].join('\n'),
)
const storeOut = path.join(dir, 'queueStore.mjs')
await build({
  entryPoints: [entryFile],
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: storeOut,
  logLevel: 'error',
})

const { moveSong, remapShuffleOrder, remapAfterInsert, placeAfterCurrent } = await import(
  pathToFileURL(outfile).href
)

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

// ── 「下一首播放」用到的两个洗牌序原语 ──────────────────────────────
// 失效同样是静默的：不抛异常，只是随机模式下「下一首播放」没生效 / 或跳错歌。
check('队列中部插入新歌后，洗牌序对应的歌曲不变', () => {
  const order = [0, 3, 1, 2] // A D B C
  const at = 2 // 插在 C（原下标 2）之前
  const remapped = remapAfterInsert(order, at)
  const newQueue = [songs[0], songs[1], { id: 9, name: 'E', artists: 'e' }, songs[2], songs[3]]
  const before = order.map((i) => songs[i].name).join('')
  const after = remapped.map((i) => newQueue[i].name).join('')
  assert.equal(after, before)
  // 新队列长 5、新元素占下标 2，重映射后应恰好覆盖 0..4 里除 2 之外的全部下标
  assert.deepEqual(
    [...remapped].sort((a, b) => a - b),
    [0, 1, 3, 4],
  )
})

check('插入在队尾时洗牌序原样（没有下标需要后移）', () => {
  assert.deepEqual(remapAfterInsert([0, 2, 1], 3), [0, 2, 1])
})

check('placeAfterCurrent：把后面的目标提到当前曲之后，其余顺序不变', () => {
  // 序列 A B C D，当前 B（下标 1），要求 D 紧接着播
  assert.deepEqual(placeAfterCurrent([0, 1, 2, 3], 1, 3), [0, 1, 3, 2])
})

check('placeAfterCurrent：目标本来就在下一位时序列不变', () => {
  assert.deepEqual(placeAfterCurrent([0, 1, 2, 3], 1, 2), [0, 1, 2, 3])
})

check('placeAfterCurrent：目标原本排在当前之前也能正确提前', () => {
  // 序列 C A B D（下标 2,0,1,3），当前 B（1），要求 C（2）紧接着播
  assert.deepEqual(placeAfterCurrent([2, 0, 1, 3], 1, 2), [0, 1, 2, 3])
})

check('placeAfterCurrent：当前曲不在序列里（序列过期）时返回 null', () => {
  assert.equal(placeAfterCurrent([0, 2, 3], 1, 3), null)
})

check('placeAfterCurrent：目标就是当前曲时返回 null（「下一首播自己」无意义）', () => {
  assert.equal(placeAfterCurrent([0, 1, 2, 3], 1, 1), null)
})

check('placeAfterCurrent 结果始终是 0..n-1 的排列', () => {
  const order = [3, 1, 0, 2]
  for (const [cur, idx] of [
    [1, 2],
    [3, 0],
    [0, 3],
    [2, 1],
  ]) {
    const out = placeAfterCurrent(order, cur, idx)
    if (!out) continue
    assert.equal(out.length, order.length)
    assert.deepEqual(
      [...out].sort((a, b) => a - b),
      [0, 1, 2, 3],
    )
  }
})

// ── 数据层「下一首播放」（insertPlayNext）────────────────────────────
// 它是本轮唯一同时做「摘除 / 插入 / 洗牌序重排」的函数：下标算错不会抛异常，
// 只会把歌插到错位置，或让随机模式里「下一首播放」根本没排到下一首。
const store = await import(pathToFileURL(storeOut).href)
const { playerState, insertPlayNext } = store

const S = (id, name) => ({ id, name, artists: 'a', source: 'netease' })
const [A, B, C, D, E] = [S(1, 'A'), S(2, 'B'), S(3, 'C'), S(4, 'D'), S(5, 'E')]
const reset = (queue, current, mode = 'repeat', order = []) => {
  playerState.queue = queue
  playerState.currentSong = current
  playerState.mode = mode
  playerState.shuffleOrder = order
}
const qnames = () => playerState.queue.map((s) => s.name).join('')

check('没有当前曲时「下一首播放」退化为追加队尾', () => {
  reset([A], null)
  insertPlayNext(B)
  assert.equal(qnames(), 'AB')
})

check('新歌插到当前曲之后（不是队尾）', () => {
  reset([A, B, C], A)
  insertPlayNext(D)
  assert.equal(qnames(), 'ADBC')
})

check('已在队尾的歌被提前到当前曲之后', () => {
  reset([A, B, C, D], A)
  insertPlayNext(D)
  assert.equal(qnames(), 'ADBC')
})

check('已经在「下一首」位置时重复点击不改动任何东西', () => {
  reset([A, B, C], A, 'shuffle', [0, 1, 2])
  insertPlayNext(B)
  assert.equal(qnames(), 'ABC')
  assert.deepEqual(playerState.shuffleOrder, [0, 1, 2])
})

check('当前曲是最后一首时插到队尾', () => {
  reset([A, B], B)
  insertPlayNext(C)
  assert.equal(qnames(), 'ABC')
})

check('当前曲已不在队列（幽灵态）时追加，不插到队首', () => {
  reset([A, B], E)
  insertPlayNext(C)
  assert.equal(qnames(), 'ABC')
})

check('随机模式下新歌被排到当前曲之后，其余随机顺序不变', () => {
  // 随机序列 A C B，当前 A；插入 D 后队列 A D B C，
  // 洗牌序应为 A D C B（原序列去掉新元素后其余顺序原样保留）
  reset([A, B, C], A, 'shuffle', [0, 2, 1])
  insertPlayNext(D)
  assert.equal(qnames(), 'ADBC')
  assert.deepEqual(playerState.shuffleOrder, [0, 1, 3, 2])
})

check('随机模式下移动已在队列的歌，同样被排到当前曲之后', () => {
  // 随机序列 A C B D，当前 A；把队尾的 D 提到 A 之后 → 队列 A D B C
  reset([A, B, C, D], A, 'shuffle', [0, 2, 1, 3])
  insertPlayNext(D)
  assert.equal(qnames(), 'ADBC')
  // 洗牌序先按「移动」重映射（原随机顺序对应的歌不变），再把 D 提到 A 之后 → A D C B
  assert.equal(playerState.shuffleOrder.map((i) => playerState.queue[i].name).join(''), 'ADCB')
})

check('随机序列过期（长度对不上）时置空，交给引擎重建', () => {
  reset([A, B, C], A, 'shuffle', [0, 1])
  insertPlayNext(D)
  assert.equal(qnames(), 'ADBC')
  assert.deepEqual(playerState.shuffleOrder, [])
})

check('同一首歌不会因为在队列里而出现两份', () => {
  reset([A, B, C], C)
  insertPlayNext(B)
  assert.equal(qnames(), 'ACB')
  assert.equal(playerState.queue.filter((s) => s.name === 'B').length, 1)
})

console.log(`\n${pass} 项通过`)
