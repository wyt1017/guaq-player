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

// ── 合成一份“收听历史” ────────────────────────────────────────────
// 周杰伦：5 首，每首听完两遍（完播强信号）
// 陈奕迅：3 首，每首只听了 1/4（弱信号）
// 一首合作曲：李玟/周杰伦，听完一遍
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
  history.push(mk(`netease:e${i}`, `奕迅歌${i}`, '陈奕迅', 60, 240, 1))
}
history.push(mk('netease:d1', '刀马旦', '李玟/周杰伦', 240, 240, 1))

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
check('亲和度 = 命中数 / 历史曲目总数', () => {
  assert.equal(rap.aff, 3 / history.length)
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

await rm(dir, { recursive: true, force: true })

if (process.exitCode === 1) {
  console.error('\n有断言未通过。')
} else {
  console.log(`\n全部 ${pass} 项通过。`)
}
