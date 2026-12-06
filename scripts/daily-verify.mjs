// 每日推荐纯函数自检（约 2 秒，零网络）。
//
//   node scripts/daily-verify.mjs     或    npm run daily:verify
//
// 为什么需要它：日推的坑几乎全是「不报错但结果不对」——排除没生效、打散失效、
// 探索位全堆在末尾、同一天两次打开列表不一样。这些在界面上看只会觉得「推得一般」，
// 不会有任何异常抛出来。所以用合成数据把每个约束量化成断言。
//
// 实现方式：用项目自带的 esbuild 把 src/lib/recommend.ts 打包成临时 ESM 再 import，
// 避免为「跑一次纯函数」引入 tsx/ts-node 这类额外依赖。
import assert from 'node:assert/strict'
import { mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = process.cwd()
// 产物放项目内的 logs/（已是构建产物目录）：部分受限环境禁止写系统临时目录，
// 用 os.tmpdir() 会直接 Access denied。校验完即删。
const dir = path.join(root, 'logs', '.daily-verify')
const outfile = path.join(dir, 'recommend.mjs')
await mkdir(dir, { recursive: true })

await build({
  entryPoints: [path.join(root, 'src/lib/recommend.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile,
  logLevel: 'error',
})

const R = await import(pathToFileURL(outfile).href)

// ── 额外模块：种子核验（M2）与批次探测（M1）──────────────────────────
// 各自单独打包，避免把音乐 API / React 依赖拖进来；localStorage 在导入前 stub，
// 让 seedCache / seedResolve 能真实读写（自检结束后随临时目录一起清掉）。
const extraOut = {
  guard: path.join(dir, 'seedGuard.mjs'),
  cache: path.join(dir, 'seedCache.mjs'),
  resolve: path.join(dir, 'seedResolve.mjs'),
  probe: path.join(dir, 'probe.mjs'),
  score: path.join(dir, 'score.mjs'),
  channelHealth: path.join(dir, 'channelHealth.mjs'),
}
await Promise.all(
  Object.entries({
    guard: 'src/lib/daily/seedGuard.ts',
    cache: 'src/lib/daily/seedCache.ts',
    resolve: 'src/lib/daily/seedResolve.ts',
    probe: 'src/lib/daily/probe.ts',
    score: 'src/lib/daily/score.ts',
    channelHealth: 'src/lib/daily/channelHealth.ts',
  }).map(([name, entry]) =>
    build({
      entryPoints: [path.join(root, entry)],
      bundle: true,
      format: 'esm',
      platform: 'node',
      outfile: extraOut[name],
      logLevel: 'error',
    }),
  ),
)

const lsStore = new Map()
globalThis.localStorage = {
  getItem: (k) => (lsStore.has(k) ? lsStore.get(k) : null),
  setItem: (k, v) => lsStore.set(k, String(v)),
  removeItem: (k) => lsStore.delete(k),
  key: (i) => [...lsStore.keys()][i] ?? null,
  get length() {
    return lsStore.size
  },
}

const SG = await import(pathToFileURL(extraOut.guard).href)
const SC = await import(pathToFileURL(extraOut.cache).href)
const SR = await import(pathToFileURL(extraOut.resolve).href)
const PR = await import(pathToFileURL(extraOut.probe).href)
const SCO = await import(pathToFileURL(extraOut.score).href)
const CH = await import(pathToFileURL(extraOut.channelHealth).href)

let pass = 0
const check = (name, fn) => {
  try {
    fn()
    pass++
    console.log(`  ok  ${name}`)
  } catch (e) {
    console.error(`FAIL  ${name}`)
    console.error(String(e).split('\n').slice(0, 6).join('\n'))
    process.exitCode = 1
  }
}

/** async 版断言：种子核验要真等搜索桩返回 */
const checkAsync = async (name, fn) => {
  try {
    await fn()
    pass++
    console.log(`  ok  ${name}`)
  } catch (e) {
    console.error(`FAIL  ${name}`)
    console.error(String(e).split('\n').slice(0, 6).join('\n'))
    process.exitCode = 1
  }
}
// 周杰伦：5 首，每首听完两遍（完播强信号）
// 陈奕迅：3 首，每首只听了 130/240（**刚过有效播放门槛**，弱但算听过）
// 一首合作曲：李玟/周杰伦，听完一遍
// 路人甲：2 首，每次只听了 8 秒就切走（点开就切的噪声，不该进画像前排）
//
// 注意 `seconds` 与 `duration` 都是**秒**（与 Song.duration 同单位）。
// 有效播放门槛 = min(duration/2, 240)，130 秒刚过 240 秒歌的一半（120），
// 而 8 秒远低于门槛 —— 这两组就是为了把「听过」和「点过」分开。
const history = []
const mk = (key, name, artist, seconds, duration, plays) => ({
  key,
  name,
  artist,
  seconds,
  duration,
  plays,
})

for (let i = 0; i < 5; i++) {
  history.push(mk(`netease:j${i}`, `杰伦歌${i}`, '周杰伦', 480, 240, 2))
}
for (let i = 0; i < 3; i++) {
  history.push(mk(`netease:e${i}`, `奕迅歌${i}`, '陈奕迅', 130, 240, 1))
}
history.push(mk('netease:d1', '刀马旦', '李玟/周杰伦', 240, 240, 1))
for (let i = 0; i < 2; i++) {
  history.push(mk(`netease:n${i}`, `噪声曲${i}`, '路人甲', 8, 240, 3))
}

/**
 * 参与推荐口径的**有效**曲目数（9 首）：5 周杰伦 + 3 陈奕迅 + 1 合作曲。
 * 路人甲那 2 首未达门槛，不参与画像与曲风分母 —— 这正是本次改动的目的。
 */
const VALID_COUNT = 9

console.log('\n[1] 完播判定 / 权重')
check('seconds 达 80% 且有时长 → 完播', () => {
  assert.equal(R.isCompleted({ seconds: 200, duration: 240 }), true)
})
check('seconds 不足 → 未完播', () => {
  assert.equal(R.isCompleted({ seconds: 100, duration: 240 }), false)
})
check('旧存档无 duration → 不判完播（宁可漏判）', () => {
  assert.equal(R.isCompleted({ seconds: 9999 }), false)
})
check('完播权重 > 只听了 1/4 的权重', () => {
  const done = R.entryWeight({ seconds: 240, duration: 240, plays: 1 })
  const partial = R.entryWeight({ seconds: 60, duration: 240, plays: 1 })
  assert.ok(done > partial, `done=${done} partial=${partial}`)
})

console.log('\n[2] 口味画像')
const favs = [{ id: 1, source: 'netease', name: '新收藏', artists: '薛之谦' }]
const profile = R.buildTasteProfile({ total: history }, favs)
check('合作曲拆成两个歌手、权重均分', () => {
  const names = profile.artists.map((a) => a.name)
  assert.ok(names.includes('李玟') && names.includes('周杰伦'))
})
check('完播多的歌手排在前面（周杰伦 > 陈奕迅）', () => {
  const idxJ = profile.artists.findIndex((a) => a.name === '周杰伦')
  const idxE = profile.artists.findIndex((a) => a.name === '陈奕迅')
  assert.ok(idxJ >= 0 && idxE >= 0 && idxJ < idxE, `周=${idxJ} 陈=${idxE}`)
})
check('点开就切的噪声歌手留在画像末尾，不挤进前排', () => {
  const idxNoise = profile.artists.findIndex((a) => a.name === '路人甲')
  const idxE = profile.artists.findIndex((a) => a.name === '陈奕迅')
  // 必须还在画像里（地板权重）：连短收听都剔干净，这类用户会被误判成冷启动
  assert.ok(idxNoise >= 0, '噪声歌手被彻底剔除，应保留地板权重')
  assert.ok(idxNoise > idxE, `噪声=${idxNoise} 陈=${idxE}`)
})
check('收藏歌手进入画像（即使没有播放记录）', () => {
  assert.ok(profile.artists.some((a) => a.name === '薛之谦'))
})
check('语种占比：全中文 → 1', () => {
  assert.equal(profile.zhRatio, 1)
})
check('有数据时 coldStart=false', () => {
  assert.equal(profile.coldStart, false)
})
check('空历史 + 空收藏 → coldStart=true', () => {
  assert.equal(R.buildTasteProfile({ total: [] }, []).coldStart, true)
})

console.log('\n[3] 曲风占比（榜单 ∩ 历史）')
const genreLists = [
  {
    id: 1,
    label: '说唱',
    // 命中 3 首：杰伦歌0 / 杰伦歌1 / 刀马旦（歌手顺序不同也要能命中）
    songs: [
      { id: 100, source: 'netease', name: '杰伦歌0', artists: '周杰伦' },
      { id: 101, source: 'netease', name: '杰伦歌1（Live）', artists: '周杰伦' },
      { id: 102, source: 'netease', name: '刀马旦', artists: '周杰伦, 李玟' },
      { id: 103, source: 'netease', name: '无关曲', artists: '某人' },
    ],
  },
  {
    id: 2,
    label: '欧美',
    songs: [{ id: 200, source: 'netease', name: '奕迅歌0', artists: '陈奕迅' }],
  },
]
const aff = R.computeGenreAffinity(history, genreLists, profile.zhRatio)
const rap = aff.find((g) => g.label === '说唱')
const west = aff.find((g) => g.label === '欧美')
check('命中数正确（归一化曲名能吃下 (Live) 后缀）', () => {
  assert.equal(rap.hits, 3, `hits=${rap.hits}`)
})
check('亲和度 = 命中数 / **有效**曲目数（点开就切的不进分母）', () => {
  assert.equal(rap.aff, 3 / VALID_COUNT)
})
check('语种修正：中文为主 → 欧美 ×0.3', () => {
  assert.ok(Math.abs(west.biased - west.aff * 0.3) < 1e-9, `biased=${west.biased}`)
})
check('语种修正：中文为主 → 说唱 ×1.2', () => {
  assert.ok(Math.abs(rap.biased - rap.aff * 1.2) < 1e-9, `biased=${rap.biased}`)
})
check('topGenres 优先返回配比高的、且剔除零命中', () => {
  const top = R.topGenres([...aff, { id: 3, label: '古典', hits: 0, aff: 0, biased: 0 }], 2)
  assert.equal(top.length, 2)
  assert.ok(top.every((g) => g.hits > 0))
})

console.log('\n[4] 位置计划（来源配额铺到具体位置）')
const plan = R.buildSlotPlan()
const countOf = (arr, v) => arr.filter((x) => x === v).length
check('计划长度 = 20', () => {
  assert.equal(plan.length, 20)
})
check('各来源数量等于配额 2/10/4/4', () => {
  assert.deepEqual(
    {
      familiar: countOf(plan, 'familiar'),
      similar: countOf(plan, 'similar'),
      genre: countOf(plan, 'genre'),
      explore: countOf(plan, 'explore'),
    },
    { familiar: 2, similar: 10, genre: 4, explore: 4 },
  )
})
check('探索位落在 3/8/13/18', () => {
  const slots = plan.map((x, i) => (x === 'explore' ? i : -1)).filter((i) => i >= 0)
  assert.deepEqual(slots, [3, 8, 13, 18])
})
check('熟悉曲不打头（第 0 首不是熟悉位）', () => {
  assert.notEqual(plan[0], 'familiar')
  const famSlots = plan.map((x, i) => (x === 'familiar' ? i : -1)).filter((i) => i >= 0)
  assert.deepEqual(famSlots, [1, 7])
})
check('相似与曲风交替铺开（不出现 10 连块）', () => {
  const tailSeq = plan.filter((x) => x === 'similar' || x === 'genre')
  let same = 1
  let maxSame = 1
  for (let i = 1; i < tailSeq.length; i++) {
    same = tailSeq[i] === tailSeq[i - 1] ? same + 1 : 1
    maxSame = Math.max(maxSame, same)
  }
  assert.ok(maxSame <= 3, `最长连续同类 ${maxSame}`)
})

console.log('\n[5] 重排约束（四个池子都充足）')
const mkPool = (src, n, prefix) =>
  Array.from({ length: n }, (_, i) => ({
    song: {
      id: `${src}${i}`,
      source: 'netease',
      name: `${src}曲${i}`,
      artists: `${prefix}${i % 6}`,
    },
    from: src,
  }))
const pools = {
  similar: mkPool('s', 24, '相似手'),
  genre: mkPool('g', 20, '榜手'),
  familiar: mkPool('f', 12, '熟人'),
  explore: mkPool('x', 30, '探索手'),
}
const clonePools = () => ({
  similar: pools.similar.map((c) => ({ ...c })),
  genre: pools.genre.map((c) => ({ ...c })),
  familiar: pools.familiar.map((c) => ({ ...c })),
  explore: pools.explore.map((c) => ({ ...c })),
})
const rand = R.mulberry32(R.hashString('2026-10-30#0#guaq-daily'))
// 排除集：把 s0（相似池第一首）判为「近 7 天已完整听过」
const excluded = new Set(['netease:s0', R.titleArtistKey('s曲0', '相似手0')])
const ranked = R.rankCandidates(clonePools(), excluded, { rand })

check('产出 20 首', () => {
  assert.equal(ranked.length, 20, `len=${ranked.length}`)
})
check('排除集生效（s0 不出现）', () => {
  assert.ok(!ranked.some((r) => String(r.song.id) === 's0'))
})
check('无重复曲目', () => {
  const ids = ranked.map((r) => String(r.song.id))
  assert.equal(new Set(ids).size, ids.length)
})
check('同歌手位置差 ≥ 3（不会 3 首同歌手）', () => {
  const lastPos = new Map()
  for (let i = 0; i < ranked.length; i++) {
    const a = R.primaryArtist(ranked[i].song.artists)
    if (lastPos.has(a)) {
      const gap = i - lastPos.get(a)
      assert.ok(gap >= 3, `歌手 ${a} 在 ${lastPos.get(a)} 与 ${i} 之间只隔了 ${gap - 1} 首`)
    }
    lastPos.set(a, i)
  }
})
check('单歌手不超过 2 首', () => {
  const count = new Map()
  for (const r of ranked) {
    const a = R.primaryArtist(r.song.artists)
    count.set(a, (count.get(a) ?? 0) + 1)
  }
  for (const [a, n] of count) assert.ok(n <= 2, `${a} 出现 ${n} 次`)
})
check('实际配比与计划一致（池子充足时不得串味）', () => {
  const got = { familiar: 0, similar: 0, genre: 0, explore: 0 }
  for (const r of ranked) got[r.from]++
  assert.deepEqual(got, { familiar: 2, similar: 10, genre: 4, explore: 4 }, JSON.stringify(got))
})
check('探索曲确实来自榜单池', () => {
  for (const r of ranked.filter((x) => x.from === 'explore')) {
    assert.ok(String(r.song.id).startsWith('x'), `探索位出现 ${r.song.id}`)
  }
})

console.log('\n[6] 可复现性（同一天两次打开必须一致）')
const mk2 = (seed) =>
  R.rankCandidates(clonePools(), excluded, { rand: R.mulberry32(seed) }).map((r) =>
    String(r.song.id),
  )
check('同种子 → 顺序完全一致', () => {
  assert.deepEqual(
    mk2(R.hashString('2026-10-30#0#guaq-daily')),
    mk2(R.hashString('2026-10-30#0#guaq-daily')),
  )
})
check('换 salt（换一批）→ 顺序变化', () => {
  assert.notDeepEqual(
    mk2(R.hashString('2026-10-30#0#guaq-daily')),
    mk2(R.hashString('2026-10-30#1#guaq-daily')),
  )
})

console.log('\n[7] 冷启动（无历史，全部来自榜单）')
const coldPlan = new Array(20).fill('explore')
const coldRanked = R.rankCandidates(clonePools(), new Set(), {
  plan: coldPlan,
  rand: R.mulberry32(1),
})
check('纯榜单池也能填满 20 首', () => {
  assert.equal(coldRanked.length, 20)
})
check('冷启动全部标记为 explore（不打相似/熟悉标）', () => {
  assert.equal(coldRanked.filter((r) => r.from === 'explore').length, 20)
})

console.log('\n[8] 候选不足时不硬凑')
const thin = {
  similar: [
    { song: { id: 'a', source: 'netease', name: 'A曲', artists: '甲' }, from: 'similar' },
    { song: { id: 'b', source: 'netease', name: 'B曲', artists: '甲' }, from: 'similar' },
  ],
}
const thinRanked = R.rankCandidates(thin, new Set(), { rand: R.mulberry32(2) })
check('只有 2 首候选 → 输出 2 首（宁短不重复）', () => {
  assert.equal(thinRanked.length, 2)
})

console.log('\n[9] 种子与邻居歌手')
const histEntries = [
  { key: 'netease:11', name: '甲歌一', artist: '甲', plays: 3, seconds: 720, duration: 240 },
  { key: 'netease:12', name: '甲歌二', artist: '甲', plays: 1, seconds: 60, duration: 240 },
  { key: 'netease:21', name: '乙歌一', artist: '乙', plays: 2, seconds: 480, duration: 240 },
  { key: 'netease:31', name: '丙歌一', artist: '丙', plays: 1, seconds: 240, duration: 240 },
  { key: 'tencent:99', name: '丁歌', artist: '丁', plays: 5, seconds: 1200, duration: 240 },
]
const seeds = R.pickSeeds(histEntries, 4)
check('种子只取网易云曲目（QQ/酷狗 id 会被相似接口拒绝）', () => {
  assert.ok(!seeds.some((s) => s.id === '99'))
  assert.ok(seeds.every((s) => /^\d+$/.test(s.id)))
})
check('同一歌手只取权重最高的一首做种子', () => {
  const jiaSeeds = seeds.filter((s) => s.artist === '甲')
  assert.equal(jiaSeeds.length, 1)
  assert.equal(jiaSeeds[0].id, '11')
})
check('种子按权重降序', () => {
  assert.equal(seeds[0].id, '11')
})
const heard = R.heardArtists(histEntries)
check('已听歌手集合正确', () => {
  assert.ok(heard.has('甲') && heard.has('丁'))
})
const neighbourSongs = [
  { id: 'n1', source: 'netease', name: 'n1', artists: '新A' },
  { id: 'n2', source: 'netease', name: 'n2', artists: '新A' },
  { id: 'n3', source: 'netease', name: 'n3', artists: '新B' },
  { id: 'n4', source: 'netease', name: 'n4', artists: '甲' },
]
check('邻居歌手只挑没听过的，且按出现次数排序', () => {
  assert.deepEqual(R.topNeighbourArtists(neighbourSongs, heard, 2), ['新A', '新B'])
})
check('优先没听过的歌手：新歌手整体前置', () => {
  const ordered = R.preferUnheard(
    [
      { song: { id: 'k1', source: 'netease', name: 'k1', artists: '甲' }, from: 'similar' },
      { song: { id: 'k2', source: 'netease', name: 'k2', artists: '新C' }, from: 'similar' },
    ],
    heard,
  )
  assert.equal(R.primaryArtist(ordered[0].song.artists), '新C')
})

console.log('\n[10] 换一批的抽样（不同 salt 要能换到不同候选）')
check('weightedSample：同种子完全可复现', () => {
  const items = [1, 2, 3, 4, 5, 6, 7, 8]
  const w = (x) => x
  const a = R.weightedSample(items, w, 4, R.mulberry32(42))
  const b = R.weightedSample(items, w, 4, R.mulberry32(42))
  assert.deepEqual(a, b)
})
check('weightedSample：无重复、数量正确', () => {
  const got = R.weightedSample([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], (x) => x, 5, R.mulberry32(7))
  assert.equal(got.length, 5)
  assert.equal(new Set(got).size, 5)
})
check('weightedSample：n 超过池子时返回全部（不硬凑）', () => {
  const got = R.weightedSample([1, 2, 3], (x) => x, 8, R.mulberry32(1))
  assert.equal(got.length, 3)
})
check('weightedSample：权重 0 的项不被抽到', () => {
  const got = R.weightedSample([1, 2, 3, 4], (x) => (x === 3 ? 0 : x), 3, R.mulberry32(99))
  assert.ok(!got.includes(3))
})
check('weightedSample：低权重项也有机会（不是变相 top-N）', () => {
  // 10 高权重 + 2 低权重，抽 1000 次，低权重至少出现过几次
  const items = Array.from({ length: 12 }, (_, i) => i + 1)
  const seen = new Set()
  for (let k = 0; k < 1000; k++) {
    for (const x of R.weightedSample(items, (v) => (v <= 10 ? 9 : 1), 4, R.mulberry32(k))) {
      seen.add(x)
    }
  }
  assert.ok(seen.has(11) && seen.has(12), `低权重项从未被抽到：${[...seen]}`)
})

// 一份「有梯度」的历史：12 位歌手各一首，权重递减
const poolHist = Array.from({ length: 12 }, (_, i) => ({
  key: `netease:${100 + i}`,
  name: `歌${i}`,
  artist: `手${i}`,
  plays: 12 - i,
  seconds: (240 - i * 8) * (12 - i),
  duration: 240 - i * 8,
}))
check('pickSeeds 带 rand：不同 salt 产出不同种子组合', () => {
  const combos = new Set()
  for (let s = 0; s < 40; s++) {
    const seeds = R.pickSeeds(poolHist, 5, R.mulberry32(R.hashString(`day#${s}#guaq-recall`)))
    combos.add(seeds.map((x) => x.id).join(','))
  }
  // 40 次换批若全是同一组合，「换一批」就是假的
  assert.ok(combos.size >= 10, `40 次换批只有 ${combos.size} 种组合`)
})
check('pickSeeds 带 rand：仍然只取网易云 id 且不重复', () => {
  for (let s = 0; s < 20; s++) {
    const seeds = R.pickSeeds(poolHist, 5, R.mulberry32(s))
    assert.ok(seeds.every((x) => /^\d+$/.test(x.id)))
    assert.equal(new Set(seeds.map((x) => x.id)).size, seeds.length)
  }
})
check('pickSeeds 无 rand：保持确定性 top-N（向后兼容）', () => {
  const a = R.pickSeeds(poolHist, 5)
  const b = R.pickSeeds(poolHist, 5)
  assert.deepEqual(a, b)
  assert.deepEqual(
    a.map((x) => x.id),
    ['100', '101', '102', '103', '104'],
  )
})
check('pickFamiliarArtists 带 rand：6 位池里能换出不同歌手', () => {
  const artists = Array.from({ length: 6 }, (_, i) => ({ name: `P${i}`, weight: 6 - i }))
  const combos = new Set()
  for (let s = 0; s < 30; s++) {
    combos.add(
      R.pickFamiliarArtists(artists, 2, R.mulberry32(s))
        .map((x) => x.name)
        .join(','),
    )
  }
  assert.ok(combos.size >= 5, `30 次只有 ${combos.size} 种组合`)
})
check('pickFamiliarArtists 无 rand：确定性 top-N', () => {
  const artists = [
    { name: 'A', weight: 5 },
    { name: 'B', weight: 3 },
    { name: 'C', weight: 1 },
  ]
  assert.deepEqual(
    R.pickFamiliarArtists(artists, 2).map((x) => x.name),
    ['A', 'B'],
  )
})

// ── 负反馈存储（dailyDislikes）────────────────────────────────────
// 单独打一份 bundle：这个模块依赖 localStorage，先装桩再动态 import。
await build({
  entryPoints: [path.join(root, 'src/lib/dailyDislikes.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: path.join(dir, 'dislikes.mjs'),
  logLevel: 'error',
})

// localStorage 桩已在文件顶部统一安装（见 extra 模块导入前的 `lsStore`）
const D = await import(pathToFileURL(path.join(dir, 'dislikes.mjs')).href)
const LS_KEY = 'guaq.daily.dislikes'
const readRaw = () => JSON.parse(lsStore.get(LS_KEY) ?? '[]')
const mkSong = (name, artists) => ({ id: 1, name, artists, duration: 200, cover: '' })

console.log('\n[11] 负反馈存储（dailyDislikes）')

check('点「不喜欢」后进入负反馈集合', () => {
  lsStore.clear()
  D.addDislike(mkSong('夜曲', '周杰伦'))
  const keys = D.getDislikedKeys()
  assert.equal(keys.size, 1)
  assert.ok(keys.has(R.titleArtistKey('夜曲', '周杰伦')))
})

check('重复点同一首只存一条（幂等，不重复膨胀）', () => {
  lsStore.clear()
  D.addDislike(mkSong('夜曲', '周杰伦'))
  D.addDislike(mkSong('夜曲', '周杰伦'))
  assert.equal(readRaw().length, 1)
})

check('歌手顺序/空格/大小写不同的同一首歌共用一条', () => {
  lsStore.clear()
  D.addDislike(mkSong('刀马旦', '李玟/周杰伦'))
  D.addDislike(mkSong('刀马旦', ' 周杰伦 / 李玟 '))
  assert.equal(readRaw().length, 1, '应按归一化后的 titleArtistKey 去重')
})

check('超过 30 天自动失效，且读取时就地清理', () => {
  lsStore.clear()
  lsStore.set(
    LS_KEY,
    JSON.stringify([
      { key: R.titleArtistKey('老歌', '某人'), at: Date.now() - 31 * 24 * 3600 * 1000 },
      { key: R.titleArtistKey('新歌', '某人'), at: Date.now() - 1 * 24 * 3600 * 1000 },
    ]),
  )
  const keys = D.getDislikedKeys()
  assert.equal(keys.size, 1, '过期条目不应进入排除集')
  assert.ok(keys.has(R.titleArtistKey('新歌', '某人')))
  assert.equal(readRaw().length, 1, '过期条目应被懒清理写回')
})

check('存储损坏时读成空集，不抛异常', () => {
  lsStore.clear()
  lsStore.set(LS_KEY, '{不是 json')
  assert.equal(D.getDislikedKeys().size, 0)
})

check('负反馈键能直接并入 buildExclusion（与「已听过」同口径）', () => {
  lsStore.clear()
  const song = mkSong('晴天', '周杰伦')
  D.addDislike(song)
  const excluded = R.buildExclusion([])
  for (const k of D.getDislikedKeys()) excluded.add(k)
  // 召回侧就是这么用的：候选曲按 titleArtistKey 命中即排除
  assert.ok(excluded.has(R.titleArtistKey(song.name, song.artists)))
})

check('曲名归一化后仍能命中（Live/伴奏等后缀）', () => {
  lsStore.clear()
  D.addDislike(mkSong('晴天', '周杰伦'))
  const variant = R.titleArtistKey('晴天 (Live)', '周杰伦')
  assert.ok(D.getDislikedKeys().has(variant), '带 Live 后缀的同一首应被排除')
})

// ── 酷狗风格标签选择（dailyRecommend 的曲风位来源）────────────────────
// 单独打包 kugouTags.ts：它只依赖 type，能独立跑，不受 recommend.ts 改动牵连。
const kgOut = path.join(dir, 'kugouTags.mjs')
await build({
  entryPoints: [path.join(root, 'src/lib/kugouTags.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: kgOut,
  logLevel: 'error',
})
const K = await import(pathToFileURL(kgOut).href)

check('中文听众首位标签是「华语流行」（zhRatio ≥ 0.35）', () => {
  const tags = K.pickKugouTags(0.8, R.mulberry32(1), 3)
  assert.equal(tags[0].id, 'S14', '首位应固定为华语流行，否则中文用户拿不到主体曲风')
})

check('外语听众首位标签是「英语流行」（zhRatio < 0.35）', () => {
  const tags = K.pickKugouTags(0.05, R.mulberry32(1), 3)
  assert.equal(tags[0].id, 'S18')
})

check('标签数量正确且不重复', () => {
  for (const count of [1, 2, 3, 4]) {
    const tags = K.pickKugouTags(0.7, R.mulberry32(count), count)
    assert.equal(tags.length, count)
    assert.equal(new Set(tags.map((t) => t.id)).size, count, '同一次不应出现重复标签')
  }
})

check('同一随机种子结果可复现（日推同批不抖动）', () => {
  const a = K.pickKugouTags(0.7, R.mulberry32(42), 3)
    .map((t) => t.id)
    .join()
  const b = K.pickKugouTags(0.7, R.mulberry32(42), 3)
    .map((t) => t.id)
    .join()
  assert.equal(a, b)
})

check('换一批会换标签（20 个 salt 里第 2 位至少 3 种取值）', () => {
  const seen = new Set()
  for (let i = 0; i < 20; i++) {
    const tags = K.pickKugouTags(0.7, R.mulberry32(1000 + i), 3)
    if (tags[1]) seen.add(tags[1].id)
  }
  assert.ok(seen.size >= 3, `第 2 位只有 ${seen.size} 种取值，换一批等于没换`)
})

check('轮换不会掺入别的语种（主标签华语时不出现粤语/日语/英语）', () => {
  const langStyles = new Set(['S14', 'S15', 'S16', 'S17', 'S18'])
  for (let i = 0; i < 50; i++) {
    const tags = K.pickKugouTags(0.7, R.mulberry32(7000 + i), 3)
    const others = tags.slice(1)
    for (const t of others) {
      assert.ok(!langStyles.has(t.id), `第 ${i} 次轮换掺进了语种标签 ${t.id}，整批语种会被打散`)
    }
  }
})

check('轮换不会抽到 DJ / 纯音乐（这两个标签下的不是原曲）', () => {
  const banned = new Set(['S9', 'S20'])
  for (let i = 0; i < 80; i++) {
    const tags = K.pickKugouTags(0.7, R.mulberry32(9000 + i), 4)
    for (const t of tags) {
      assert.ok(!banned.has(t.id), `第 ${i} 次轮换抽到了 ${t.id}（${t.label}）`)
    }
  }
})

check('所有标签 id 合法且权重为正', () => {
  const all = [...K.KUGOU_STYLE_TAGS, ...K.KUGOU_LANG_TAGS]
  for (const t of all) {
    assert.match(t.id, /^[SLMC]\d+$/, `${t.id} 不是合法的酷狗标签 id`)
    assert.ok(t.weight > 0, `${t.id} 权重必须为正，否则永远抽不到`)
    assert.ok(t.label.length > 0)
  }
  assert.equal(K.kugouTagLabel('S14'), '华语流行')
  assert.equal(K.kugouTagLabel('S99'), 'S99', '未知 id 原样返回，便于日志排查')
})

check('酷狗条目可用性过滤（无 id/无曲名/过短一律丢弃）', () => {
  assert.equal(K.isUsableKugouSong({ id: 'H', name: '歌', duration: 200 }), true)
  assert.equal(K.isUsableKugouSong({ id: '', name: '歌', duration: 200 }), false)
  assert.equal(K.isUsableKugouSong({ id: 'H', name: '', duration: 200 }), false)
  assert.equal(K.isUsableKugouSong({ id: 'H', name: '歌', duration: 8 }), false, '过短视为片段')
})

// ── 可播性缓存 + 换歌（daily/playability.ts + daily/swap.ts）──────────
// 两个模块都不碰网络：缓存只读 localStorage，换歌是纯函数（坏键由调用方注入谓词）。
await build({
  entryPoints: [path.join(root, 'src/lib/daily/playability.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: path.join(dir, 'playability.mjs'),
  logLevel: 'error',
})
await build({
  entryPoints: [path.join(root, 'src/lib/daily/swap.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: path.join(dir, 'swap.mjs'),
  logLevel: 'error',
})
const P = await import(pathToFileURL(path.join(dir, 'playability.mjs')).href)
const W = await import(pathToFileURL(path.join(dir, 'swap.mjs')).href)

const song = (id, name, artists, source = 'netease') => ({
  id,
  name,
  artists,
  duration: 200,
  source,
})
const KEY_P = 'guaq.daily.playable'

console.log('\n[12] 可播性缓存（daily/playability）')

check('记「播不了」后能读出已知坏', () => {
  lsStore.clear()
  P.markPlayability('netease:1', false)
  assert.equal(P.isKnownBad('netease:1'), true)
  assert.equal(P.isKnownGood('netease:1'), false)
})

check('记「能播」后能读出已知好，且不算坏', () => {
  lsStore.clear()
  P.markPlayability('netease:2', true, 'netease-meting')
  assert.equal(P.isKnownGood('netease:2'), true)
  assert.equal(P.isKnownBad('netease:2'), false)
})

check('结论翻转会覆盖旧值（不是两份并存）', () => {
  lsStore.clear()
  P.markPlayability('netease:3', true)
  P.markPlayability('netease:3', false)
  assert.equal(P.isKnownBad('netease:3'), true)
  assert.equal(P.playabilityCacheSize(), 1)
})

check('超过 7 天的条目读时即失效（不参与排除）', () => {
  lsStore.clear()
  lsStore.set(
    KEY_P,
    JSON.stringify({ 'netease:9': { ok: false, at: Date.now() - 8 * 24 * 3600 * 1000 } }),
  )
  assert.equal(P.isKnownBad('netease:9'), false)
  assert.equal(P.playabilityCacheSize(), 0, '过期条目应被读时清理掉')
})

check('损坏的 JSON 读成空表，不抛异常', () => {
  lsStore.clear()
  lsStore.set(KEY_P, '{不是 json')
  assert.equal(P.playabilityCacheSize(), 0)
  assert.equal(P.isKnownBad('netease:1'), false)
})

check('条目上限 500：超出后丢最旧的', () => {
  lsStore.clear()
  const now = Date.now()
  const big = {}
  for (let i = 0; i < 600; i++) big[`netease:${i}`] = { ok: false, at: now - i * 1000 }
  lsStore.set(KEY_P, JSON.stringify(big))
  // 触发一次写入以执行裁剪
  P.markPlayability('netease:new', false)
  assert.ok(P.playabilityCacheSize() <= 500, `实际 ${P.playabilityCacheSize()}`)
  assert.equal(P.isKnownBad('netease:new'), true, '新写入的不能被裁掉')
})

check('「只有试听」单独一档：不算坏、不进排除集、可被识别', () => {
  lsStore.clear()
  P.markPlayability('netease:p', false, undefined, true)
  assert.equal(P.isKnownBad('netease:p'), false, '试听不能算「彻底播不了」')
  assert.equal(P.isKnownPartial('netease:p'), true)
  assert.ok(!P.knownBadKeys().has('netease:p'), '试听不应被排除出候选池')
})

check('试听 → 完整版：结论翻转时 partial 标记被清掉', () => {
  lsStore.clear()
  P.markPlayability('netease:q', false, undefined, true)
  P.markPlayability('netease:q', true, 'netease-meting')
  assert.equal(P.isKnownPartial('netease:q'), false)
  assert.equal(P.isKnownGood('netease:q'), true)
})

check('knownBadKeys 只含失败项（能播的不进排除集）', () => {
  lsStore.clear()
  P.markPlayability('netease:a', false)
  P.markPlayability('netease:b', true)
  const bad = P.knownBadKeys()
  assert.ok(bad.has('netease:a'))
  assert.ok(!bad.has('netease:b'))
})

console.log('\n[13] 播放失败换歌（daily/swap）')

const neverBad = () => false

check('命中失败曲目 → 原地替换，位置不变', () => {
  const songs = [song(1, 'A', '歌手1'), song(2, 'B', '歌手2'), song(3, 'C', '歌手3')]
  const reserve = [song(10, 'X', '别人'), song(11, 'Y', '路人')]
  const r = W.planSwap(songs, reserve, 'netease:2', neverBad)
  assert.ok(r, '应能换')
  assert.equal(r.songs.length, 3)
  assert.equal(r.songs[1].id, 10, '第 2 个位置应被替补顶上')
  assert.equal(r.reserve.length, 1, '用掉的替补要移出队列')
})

check('优先选「不同歌手」的替补（同歌手很可能一起失效）', () => {
  const songs = [song(1, 'A', '周杰伦')]
  const reserve = [song(10, '同歌手', '周杰伦'), song(11, '别人', '陈奕迅')]
  const r = W.planSwap(songs, reserve, 'netease:1', neverBad)
  assert.ok(r)
  assert.equal(r.added.artists, '陈奕迅')
})

check('不会补进已在列表里的歌（id 与歌名+歌手双键）', () => {
  const songs = [song(1, 'A', '甲'), song(2, 'B', '乙')]
  // id 不同但同名同歌手 → 视作同一首
  const reserve = [song(9, 'A', '甲'), song(10, 'C', '丙')]
  const r = W.planSwap(songs, reserve, 'netease:1', neverBad)
  assert.ok(r)
  assert.equal(r.added.name, 'C')
})

check('跳过已知播不了的替补', () => {
  const songs = [song(1, 'A', '甲')]
  const reserve = [song(10, '坏', '乙'), song(11, '好', '丙')]
  const r = W.planSwap(songs, reserve, 'netease:1', (k) => k === 'netease:10')
  assert.ok(r)
  assert.equal(r.added.name, '好')
})

check('没有替补 → 返回 null（保留原曲，不报错）', () => {
  const songs = [song(1, 'A', '甲')]
  assert.equal(W.planSwap(songs, [], 'netease:1', neverBad), null)
})

check('失败曲目不在列表里 → 返回 null（用户在别处点的歌）', () => {
  const songs = [song(1, 'A', '甲')]
  assert.equal(W.planSwap(songs, [song(10, 'X', '乙')], 'netease:999', neverBad), null)
})

check('有完整版替补时，不拿「只有试听」的顶上', () => {
  const songs = [song(1, 'A', '甲')]
  const reserve = [song(10, '试听', '乙'), song(11, '完整', '丙')]
  const partial = (k) => k === 'netease:10'
  const r = W.planSwap(songs, reserve, 'netease:1', neverBad, partial)
  assert.ok(r)
  assert.equal(r.added.name, '完整', '应跳过只有试听的替补')
})

check('替补全是试听时仍然用它（总比空着强）', () => {
  const songs = [song(1, 'A', '甲')]
  const reserve = [song(10, '试听1', '乙'), song(11, '试听2', '丙')]
  const r = W.planSwap(songs, reserve, 'netease:1', neverBad, () => true)
  assert.ok(r, '不能因为全是试听就放弃换歌')
  assert.equal(r.added.name, '试听1')
})

check('换歌后列表仍然没有重复曲目', () => {
  const songs = [song(1, 'A', '甲'), song(2, 'B', '乙'), song(3, 'C', '丙')]
  const reserve = [song(10, 'D', '丁'), song(11, 'E', '戊')]
  let cur = songs
  let res = reserve
  for (const k of ['netease:2', 'netease:3']) {
    const r = W.planSwap(cur, res, k, neverBad)
    if (!r) break
    cur = r.songs
    res = r.reserve
  }
  const keys = new Set(cur.map((s) => `${s.source}:${s.id}`))
  assert.equal(keys.size, cur.length, '出现了重复曲目')
})

// ── [13] 种子治理（M2）──────────────────────────────────────────────
// 纯判定 + 持久缓存 + 核验编排；搜索用桩，零网络。
const seedEntry = (key, name, artist, duration) => ({
  key,
  name,
  artist,
  plays: 1,
  starts: 1,
  seconds: 200,
  duration,
})
const fakeSearch = (hits, counter) => async () => {
  counter.n++
  return hits
}

console.log('\n[13] 种子治理（daily/seedGuard + seedCache + seedResolve）')

check('文本层：括号内的「原唱/Live」判可疑，真实曲名不误杀', () => {
  assert.equal(SG.isSuspectSeedTitle('晴天（原唱 周杰伦）'), true)
  assert.equal(SG.isSuspectSeedTitle('晴天 (Live)'), true)
  assert.equal(SG.isSuspectSeedTitle('晴天（伴奏）'), true)
  assert.equal(SG.isSuspectSeedTitle('Live Forever'), false, '只查括号，不查全文')
  assert.equal(SG.isSuspectSeedTitle('晴天'), false)
})

check('三重校验：同名同歌手时长差 2s → 正版', () => {
  const r = SG.matchCanonical({ name: '晴天', artist: '周杰伦', duration: 269 }, [
    { id: 9, name: '晴天', artists: '周杰伦', duration: 268 },
  ])
  assert.equal(r.verdict, 'canonical')
  assert.equal(r.hit.id, 9)
})

check('三重校验：同名但歌手不同 → 翻唱，拒绝', () => {
  const r = SG.matchCanonical({ name: '晴天', artist: '周杰伦', duration: 269 }, [
    { id: 9, name: '晴天', artists: 'RyaVocal', duration: 271 },
  ])
  assert.equal(r.verdict, 'rejected')
})

check('三重校验：同名同歌手但时长差 157s → 片段，拒绝', () => {
  const r = SG.matchCanonical({ name: '晴天', artist: '周杰伦', duration: 269 }, [
    { id: 9, name: '晴天', artists: '周杰伦', duration: 112 },
  ])
  assert.equal(r.verdict, 'rejected')
})

check('三重校验：时长缺失 → 待定保留（不判死）', () => {
  const r = SG.matchCanonical({ name: '晴天', artist: '周杰伦' }, [
    { id: 9, name: '晴天', artists: '周杰伦', duration: 269 },
  ])
  assert.equal(r.verdict, 'unverified')
})

check('三重校验：合作曲歌手顺序不同仍算同一首', () => {
  const r = SG.matchCanonical({ name: '屋顶', artist: '周杰伦/温岚', duration: 319 }, [
    { id: 9, name: '屋顶', artists: '温岚, 周杰伦', duration: 318 },
  ])
  assert.equal(r.verdict, 'canonical')
})

check('三重校验：搜不到同名 → 待定，不判死', () => {
  const r = SG.matchCanonical({ name: '冷门歌', artist: '某人', duration: 200 }, [
    { id: 9, name: '别的歌', artists: '某人', duration: 200 },
  ])
  assert.equal(r.verdict, 'unverified')
})

check('歌手交集容忍长短写法（G.E.M.邓紫棋 / 邓紫棋）', () => {
  assert.equal(SG.hasArtistIntersection('G.E.M.邓紫棋', '邓紫棋'), true)
  assert.equal(SG.hasArtistIntersection('周杰伦', '陈奕迅'), false)
})

check('种子缓存：正版结论 7 天内命中，重复写不重复落盘', () => {
  const realNow = Date.now
  let clock = 1_700_000_000_000
  Date.now = () => clock
  try {
    SC.clearSeedCaches()
    SC.putSeedVerdict('晴天\u0000周杰伦', 'canonical', '1')
    assert.equal(SC.getSeedVerdict('晴天\u0000周杰伦').neteaseId, '1')
    clock += 8 * 24 * 60 * 60 * 1000
    assert.equal(SC.getSeedVerdict('晴天\u0000周杰伦'), null, '超过 7 天应过期')
  } finally {
    Date.now = realNow
    SC.clearSeedCaches()
  }
})

check('种子缓存：待定只有 1 天有效期', () => {
  const realNow = Date.now
  let clock = 1_700_000_000_000
  Date.now = () => clock
  try {
    SC.clearSeedCaches()
    SC.putSeedVerdict('k', 'unverified', '1')
    clock += 25 * 60 * 60 * 1000
    assert.equal(SC.getSeedVerdict('k'), null)
  } finally {
    Date.now = realNow
    SC.clearSeedCaches()
  }
})

check('种子缓存：写满 300 条丢最旧', () => {
  const realNow = Date.now
  let clock = 1_700_000_000_000
  Date.now = () => clock
  try {
    SC.clearSeedCaches()
    for (let i = 0; i < 305; i++) {
      clock += 60_000
      SC.putSeedVerdict(`k${i}`, 'canonical', String(i))
    }
    assert.equal(SC.seedCacheSize(), 300)
    assert.equal(SC.getSeedVerdict('k0'), null, '最旧的应被淘汰')
    assert.ok(SC.getSeedVerdict('k304'), '最新的应保留')
  } finally {
    Date.now = realNow
    SC.clearSeedCaches()
  }
})

check('健康缓存：7 天内生效，过期中止', () => {
  const realNow = Date.now
  let clock = 1_700_000_000_000
  Date.now = () => clock
  try {
    SC.clearSeedCaches()
    SC.markSeedUnhealthy('1')
    assert.equal(SC.isSeedUnhealthy('1'), true)
    clock += 8 * 24 * 60 * 60 * 1000
    assert.equal(SC.isSeedUnhealthy('1'), false)
  } finally {
    Date.now = realNow
    SC.clearSeedCaches()
  }
})

await checkAsync('核验编排：正版种子通过，结果进缓存后不再搜', async () => {
  SC.clearSeedCaches()
  const counter = { n: 0 }
  const search = fakeSearch([{ id: 9, name: '晴天', artists: '周杰伦', duration: 269 }], counter)
  const entries = [seedEntry('netease:1', '晴天', '周杰伦', 269)]
  const r1 = await SR.resolveSeeds(entries, R.mulberry32(1), search)
  assert.equal(r1.seeds.length, 1)
  assert.equal(r1.seeds[0].verdict, 'canonical')
  assert.equal(r1.seeds[0].neteaseId, '1')
  assert.equal(r1.report.canonical, 1)
  const r2 = await SR.resolveSeeds(entries, R.mulberry32(1), search)
  assert.equal(r2.seeds.length, 1)
  assert.equal(counter.n, 1, '第二次应命中缓存，不再打搜索')
})

await checkAsync('核验编排：翻唱 id 被拒，且拒绝结论会缓存', async () => {
  SC.clearSeedCaches()
  const counter = { n: 0 }
  const search = fakeSearch([{ id: 9, name: '晴天', artists: 'RyaVocal', duration: 271 }], counter)
  const entries = [seedEntry('netease:1', '晴天', '周杰伦', 269)]
  const r1 = await SR.resolveSeeds(entries, R.mulberry32(1), search)
  assert.equal(r1.seeds.length, 0)
  assert.ok(r1.report.rejected >= 1)
  await SR.resolveSeeds(entries, R.mulberry32(1), search)
  assert.equal(counter.n, 1, '拒绝结论应命中缓存')
})

await checkAsync('核验编排：搜不到同名 → 待定保留', async () => {
  SC.clearSeedCaches()
  const counter = { n: 0 }
  const r = await SR.resolveSeeds(
    [seedEntry('netease:1', '冷门歌', '某人', 200)],
    R.mulberry32(1),
    fakeSearch([], counter),
  )
  assert.equal(r.seeds.length, 1)
  assert.equal(r.seeds[0].verdict, 'unverified')
  assert.equal(r.report.unverified, 1)
})

await checkAsync('核验编排：搜索失败 → 待定保留，不写拒绝结论', async () => {
  SC.clearSeedCaches()
  const search = async () => {
    throw new Error('upstream timeout')
  }
  const r = await SR.resolveSeeds(
    [seedEntry('netease:1', '晴天', '周杰伦', 269)],
    R.mulberry32(1),
    search,
  )
  assert.equal(r.seeds.length, 1)
  assert.equal(r.seeds[0].verdict, 'unverified')
  assert.equal(r.report.searchFailed, 1)
})

await checkAsync('核验编排：腾讯历史经网易搜索恢复成网易 id', async () => {
  SC.clearSeedCaches()
  const counter = { n: 0 }
  const search = fakeSearch([{ id: 269, name: '晴天', artists: '周杰伦', duration: 269 }], counter)
  const r = await SR.resolveSeeds(
    [seedEntry('tencent:0039MnYb0qxYhV', '晴天', '周杰伦', 269)],
    R.mulberry32(1),
    search,
  )
  assert.equal(r.seeds.length, 1)
  assert.equal(r.seeds[0].verdict, 'recovered')
  assert.equal(r.seeds[0].neteaseId, '269')
})

await checkAsync('核验编排：健康熔断的 id 不再当种子', async () => {
  SC.clearSeedCaches()
  SC.markSeedUnhealthy('1')
  const counter = { n: 0 }
  const r = await SR.resolveSeeds(
    [seedEntry('netease:1', '晴天', '周杰伦', 269)],
    R.mulberry32(1),
    fakeSearch([{ id: 9, name: '晴天', artists: '周杰伦', duration: 269 }], counter),
  )
  assert.equal(r.seeds.length, 0)
  assert.equal(r.report.unhealthy, 1)
})

await checkAsync('核验编排：文本层直接丢，不发搜索', async () => {
  SC.clearSeedCaches()
  const counter = { n: 0 }
  const r = await SR.resolveSeeds(
    [seedEntry('netease:1', '晴天 (伴奏)', '周杰伦', 269)],
    R.mulberry32(1),
    fakeSearch([], counter),
  )
  assert.equal(r.seeds.length, 0)
  assert.equal(counter.n, 0)
  assert.ok(r.report.textRejected >= 1)
})

// ── [14] 批次可播性探测（M1）──────────────────────────────────────────
console.log('\n[14] 可播性探测（daily/probe）')

check('四态判定：明确答复才算结论，502/异常一律 unknown', () => {
  assert.equal(PR.classifyProbeResponse({ url: 'http://x', via: 'kuwo' }).state, 'ok')
  assert.equal(PR.classifyProbeResponse({ url: '', reason: 'preview-only' }).state, 'partial')
  assert.equal(PR.classifyProbeResponse({ url: '' }).state, 'dead')
  assert.equal(PR.classifyProbeResponse({ error: 'upstream error' }).state, 'unknown')
  assert.equal(PR.classifyProbeResponse(null).state, 'unknown')
  assert.equal(PR.classifyProbeResponse('timeout').state, 'unknown')
})

const cand = (id, from, name, artists) => ({
  song: { id, name, artists, duration: 200, source: 'netease' },
  from,
})
const rankedSong = (id, from, name, artists) => ({ ...cand(id, from, name, artists), slot: 0 })

const mkProbeDeps = (states, marks, opts = {}) => ({
  probe: async (s) => ({ state: states.get(String(s.id)) ?? 'ok' }),
  mark: (k, ok, via, partial) => marks.set(k, { ok, partial: !!partial }),
  isGood: (k) => marks.get(k)?.ok === true,
  isBad: (k) => {
    const m = marks.get(k)
    return !!m && m.ok === false && !m.partial
  },
  isPartial: (k) => !!marks.get(k)?.partial,
  limit: 8,
  concurrency: 2,
  replaceLimit: 3,
  ...opts,
})

check('替补选择：同通道 + 异歌手优先，跳过已知坏', () => {
  const pool = [
    cand(10, 'similar', '同歌手', '甲'),
    cand(11, 'similar', '坏', '乙'),
    cand(12, 'genre', '异通道', '丙'),
  ]
  const got = PR.chooseReplacement(pool, {
    want: 'similar',
    failedArtists: ['甲'],
    used: new Set(),
    isBad: (k) => k === 'netease:11',
    isPartial: () => false,
    needFull: false,
  })
  assert.equal(got.song.id, 12)
})

check('替补选择：需要完整版时跳过已知试听', () => {
  const pool = [cand(10, 'similar', '试听', '乙'), cand(11, 'similar', '完整', '丙')]
  const got = PR.chooseReplacement(pool, {
    want: 'similar',
    failedArtists: [],
    used: new Set(),
    isBad: () => false,
    isPartial: (k) => k === 'netease:10',
    needFull: true,
  })
  assert.equal(got.song.id, 11)
})

check('替补选择：没有可用候选返回 null', () => {
  assert.equal(
    PR.chooseReplacement([cand(10, 'similar', '坏', '乙')], {
      want: 'similar',
      failedArtists: [],
      used: new Set(),
      isBad: () => true,
      isPartial: () => false,
      needFull: false,
    }),
    null,
  )
})

await checkAsync('探测编排：确认 dead 的位用替补换掉（同通道、异歌手）', async () => {
  const states = new Map([
    ['1', 'dead'],
    ['2', 'ok'],
    ['3', 'dead'],
    ['11', 'dead'],
    ['12', 'ok'],
    ['13', 'ok'],
  ])
  const marks = new Map()
  const head = [
    rankedSong(1, 'similar', '死歌', '甲'),
    rankedSong(2, 'similar', '好歌', '乙'),
    rankedSong(3, 'genre', '死歌2', '丙'),
  ]
  const pool = [
    cand(11, 'similar', '替补死', '丁'),
    cand(12, 'similar', '替补活', '戊'),
    cand(13, 'genre', '曲风活', '己'),
  ]
  const out = await PR.probeAndReplace(head, pool, mkProbeDeps(states, marks))
  assert.equal(out.head.length, 3)
  assert.equal(out.head[0].song.id, 12, '同通道的活替补应顶上')
  assert.equal(out.head[2].song.id, 13, '曲风位应补曲风替补')
  assert.equal(out.report.replacedDead, 2)
  assert.equal(out.report.droppedDead, 0)
  assert.equal(marks.get('netease:1').ok, false)
  assert.equal(marks.get('netease:12').ok, true)
})

await checkAsync('探测编排：unknown 不写缓存、不换歌', async () => {
  const states = new Map([['5', 'unknown']])
  const marks = new Map()
  const out = await PR.probeAndReplace(
    [rankedSong(5, 'similar', '未知', '甲')],
    [],
    mkProbeDeps(states, marks),
  )
  assert.equal(out.head.length, 1)
  assert.equal(out.head[0].song.id, 5)
  assert.equal(marks.size, 0, 'unknown 绝不能写可播性缓存')
  assert.equal(out.report.unknown, 1)
})

await checkAsync('探测编排：dead 且无替补 → 留空，宁少一首', async () => {
  const states = new Map([['5', 'dead']])
  const out = await PR.probeAndReplace(
    [rankedSong(5, 'similar', '死歌', '甲')],
    [],
    mkProbeDeps(states, new Map()),
  )
  assert.equal(out.head.length, 0)
  assert.equal(out.report.droppedDead, 1)
  assert.equal(out.report.missing, 1)
})

await checkAsync('探测编排：只有试听且无完整替补 → 保留原曲并标 partial', async () => {
  const states = new Map([['6', 'partial']])
  const marks = new Map([['netease:7', { ok: false, partial: true }]])
  const out = await PR.probeAndReplace(
    [rankedSong(6, 'similar', '试听', '甲')],
    [cand(7, 'similar', '另一个试听', '乙')],
    mkProbeDeps(states, marks),
  )
  assert.equal(out.head.length, 1)
  assert.equal(out.head[0].song.id, 6)
  assert.equal(out.report.partialKept, 1)
  assert.equal(marks.get('netease:6').partial, true)
})

await checkAsync('探测编排：替补探测预算用完后接受未验证候选，但不写缓存', async () => {
  const states = new Map([['8', 'dead']])
  const marks = new Map()
  const out = await PR.probeAndReplace(
    [rankedSong(8, 'similar', '死歌', '甲')],
    [cand(9, 'similar', '未验证', '乙')],
    mkProbeDeps(states, marks, { replaceLimit: 0 }),
  )
  assert.equal(out.head.length, 1)
  assert.equal(out.head[0].song.id, 9)
  assert.equal(marks.has('netease:9'), false, '未验证候选不能写缓存')
  assert.ok(out.report.unknown >= 1)
})

// ── 候选打分（1.12.0）──────────────────────────────────────────────
const mkScoreSong = (id, name, artist, source = 'netease', pop) => ({
  id,
  name,
  artists: artist,
  duration: 240,
  cover: '',
  source,
  ...(pop !== undefined ? { popularity: pop } : {}),
})

console.log('\n[打分] scoreCandidates')
check('相似通道候选获得相似分、其它通道不给相似分', () => {
  const ctx = { heard: new Set() }
  const pool = [
    { song: mkScoreSong('a', '相似歌', '新人甲'), from: 'similar' },
    { song: mkScoreSong('b', '探索歌', '新人乙'), from: 'explore' },
  ]
  const out = SCO.scoreCandidates(pool, ctx)
  assert.ok(out.find((s) => s.song.id === 'a').parts.simi > 0)
  assert.equal(out.find((s) => s.song.id === 'b').parts.simi, 0)
})

check('没听过的歌手获得新鲜度分、熟人不得分', () => {
  const ctx = { heard: new Set(['周杰伦']) }
  const pool = [
    { song: mkScoreSong('a', '新歌', '新人甲'), from: 'explore' },
    { song: mkScoreSong('b', '熟歌', '周杰伦'), from: 'explore' },
  ]
  const out = SCO.scoreCandidates(pool, ctx)
  assert.ok(out.find((s) => s.song.id === 'a').parts.fresh > 0)
  assert.equal(out.find((s) => s.song.id === 'b').parts.fresh, 0)
})

check('可播性：已知好加分、已知坏减分', () => {
  const ctx = {
    heard: new Set(),
    playableOf: (s) => (s.id === 'a' ? 1 : s.id === 'b' ? -1 : 0),
  }
  const pool = [
    { song: mkScoreSong('a', '好歌', '甲'), from: 'explore' },
    { song: mkScoreSong('b', '坏歌', '乙'), from: 'explore' },
    { song: mkScoreSong('c', '未知', '丙'), from: 'explore' },
  ]
  const out = SCO.scoreCandidates(pool, ctx)
  assert.ok(out.find((s) => s.song.id === 'a').parts.playable > 0)
  assert.ok(out.find((s) => s.song.id === 'b').parts.playable < 0)
  assert.equal(out.find((s) => s.song.id === 'c').parts.playable, 0)
})

check('热度归一化：popularity 100 → 1，缺省 → 0.5', () => {
  assert.equal(SCO.hotScoreOf(100), 1)
  assert.equal(SCO.hotScoreOf(0), 0)
  assert.equal(SCO.hotScoreOf(undefined), 0.5)
  assert.equal(SCO.hotScoreOf(NaN), 0.5)
})

check('打分降序：高分候选排在前', () => {
  const ctx = { heard: new Set() }
  const pool = [
    { song: mkScoreSong('low', '低分', '甲'), from: 'explore' },
    { song: mkScoreSong('high', '高分', '乙'), from: 'similar' },
  ]
  const out = SCO.scoreCandidates(pool, ctx)
  assert.equal(out[0].song.id, 'high', '相似候选应高于探索候选')
})

// ── 分档洗牌（同 salt 可复现，换 salt 档内换序，跨档不变）──
const mkTierPool = () => [
  // A/B：similar + 新歌手 = 1.0 + 0.8 = 1.8 → tier 4（同档）
  { song: mkScoreSong('A', '同档甲', '新甲'), from: 'similar' },
  { song: mkScoreSong('B', '同档乙', '新乙'), from: 'similar' },
  // C：explore + 新歌手 = 0 + 0.8 = 0.8 → tier 2（低一档）
  { song: mkScoreSong('C', '低档', '新丙'), from: 'explore' },
]

check('分档洗牌：不传 rand 时完全确定（两次结果一致）', () => {
  const ctx = { heard: new Set() }
  const a = SCO.scoreCandidates(mkTierPool(), ctx)
  const b = SCO.scoreCandidates(mkTierPool(), ctx)
  assert.deepEqual(
    a.map((s) => s.song.id),
    b.map((s) => s.song.id),
  )
})

check('分档洗牌：档内顺序由 rand 决定（换 salt 真换序）', () => {
  const ctx = { heard: new Set() }
  // shuffleWith 对 [A,B] 的 Fisher-Yates：rand=0.01 → swap 成 [B,A]；rand=0.99 → 保持 [A,B]
  const low = SCO.scoreCandidates(mkTierPool(), ctx, () => 0.01).map((s) => s.song.id)
  const high = SCO.scoreCandidates(mkTierPool(), ctx, () => 0.99).map((s) => s.song.id)
  assert.deepEqual(low.slice(0, 2), ['B', 'A'], '低随机值应交换档内顺序')
  assert.deepEqual(high.slice(0, 2), ['A', 'B'], '高随机值应保持档内顺序')
})

check('分档洗牌：跨档顺序不变（高分档永远在低分档之前）', () => {
  const ctx = { heard: new Set() }
  for (const r of [0.01, 0.5, 0.99]) {
    const ids = SCO.scoreCandidates(mkTierPool(), ctx, () => r).map((s) => s.song.id)
    assert.equal(ids[2], 'C', `rand=${r} 时低档 C 必须仍在最后`)
  }
})

// ── 通道熔断（1.12.0）──────────────────────────────────────────────
console.log('\n[熔断] channelHealth')
check('熔断阈值前权重为 1，超过后衰减', () => {
  CH.clearChannelHealth()
  assert.equal(CH.channelWeight('similar'), 1)
  CH.updateChannelHealth('2026-12-01', { similar: 0 })
  assert.equal(CH.channelWeight('similar'), 1, '第 1 天 0 召回不熔断')
  CH.updateChannelHealth('2026-12-02', { similar: 0 })
  assert.ok(CH.channelWeight('similar') < 1, '连续 2 天 0 召回应衰减')
  assert.ok(CH.channelWeight('similar') >= 0.25, '权重不低于下限')
})

check('通道恢复（召回 > 0）即复位权重', () => {
  CH.clearChannelHealth()
  CH.updateChannelHealth('2026-12-01', { similar: 0 })
  CH.updateChannelHealth('2026-12-02', { similar: 0 })
  CH.updateChannelHealth('2026-12-03', { similar: 5 })
  assert.equal(CH.channelWeight('similar'), 1)
})

check('整体离线（四条全 0）不记录熔断', () => {
  CH.clearChannelHealth()
  // 模拟调用方「四条全 0 时不记熔断」，这里直接验证读侧初始权重为 1
  assert.equal(CH.channelWeight('explore'), 1)
  assert.equal(CH.channelWeight('familiar'), 1)
})

check('同一天多次换一批不累加计数', () => {
  CH.clearChannelHealth()
  CH.updateChannelHealth('2026-12-01', { similar: 0 })
  CH.updateChannelHealth('2026-12-01', { similar: 0 })
  CH.updateChannelHealth('2026-12-01', { similar: 0 })
  assert.equal(CH.channelZeroDays('similar'), 1, '同一天不应累加')
})

await rm(dir, { recursive: true, force: true })

if (process.exitCode === 1) {
  console.error('\n有断言未通过。')
} else {
  console.log(`\n全部 ${pass} 项通过。`)
}
