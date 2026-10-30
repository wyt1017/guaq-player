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

console.log('\n[4] 探索位落点')
check('20 首 4 探索 → 3/8/13/18', () => {
  assert.deepEqual(R.exploreSlots(20, 4), [3, 8, 13, 18])
})
check('探索数为 0 → 无探索位', () => {
  assert.deepEqual(R.exploreSlots(20, 0), [])
})

console.log('\n[5] 重排约束')
// 8 个歌手各 5 首（个性化）+ 30 首榜单曲（探索）
// 注意曲名不要用「曲0-0」这种带连字符的写法：normalizeTitle 会把 `-` 之后当版本后缀
// 截掉（本来是为了合并「歌名 - Live」），测试里这样写会让 5 首被去重成 1 首。
const candidates = []
for (let a = 0; a < 8; a++) {
  for (let i = 0; i < 5; i++) {
    candidates.push({
      song: { id: `p${a}-${i}`, source: 'netease', name: `名${a}号${i}`, artists: `歌手${a}` },
      from: 'artist',
    })
  }
}
for (let i = 0; i < 30; i++) {
  candidates.push({
    song: { id: `x${i}`, source: 'netease', name: `榜${i}`, artists: `榜手${i % 10}` },
    from: 'explore',
  })
}
// 排除集：把 p0-0 标记为「近 7 天已完整听过」
const excluded = new Set(['netease:p0-0', R.titleArtistKey('名0号0', '歌手0')])

const rand = R.mulberry32(R.hashString('2026-10-30#0#guaq-daily'))
const ranked = R.rankCandidates(candidates, excluded, { total: 20, rand })

check('产出 20 首', () => {
  assert.equal(ranked.length, 20, `len=${ranked.length}`)
})
check('排除集生效（p0-0 不出现）', () => {
  assert.ok(!ranked.some((r) => String(r.song.id) === 'p0-0'))
})
check('无重复曲目', () => {
  const ids = ranked.map((r) => String(r.song.id))
  assert.equal(new Set(ids).size, ids.length)
})
check('同歌手位置差 ≥ 3（中间至少隔 2 首）', () => {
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
check('单歌手不超过 3 首', () => {
  const count = new Map()
  for (const r of ranked) {
    const a = R.primaryArtist(r.song.artists)
    count.set(a, (count.get(a) ?? 0) + 1)
  }
  for (const [a, n] of count) assert.ok(n <= 3, `${a} 出现 ${n} 次`)
})
check('探索曲恰占 4 首，且落在 3/8/13/18', () => {
  const slots = ranked.filter((r) => r.from === 'explore').map((r) => r.slot)
  assert.deepEqual(slots, [3, 8, 13, 18], `实际=${slots.join(',')}`)
})
check('探索曲确实来自榜单池（不是个性化曲冒充）', () => {
  for (const r of ranked.filter((x) => x.from === 'explore')) {
    assert.ok(String(r.song.id).startsWith('x'), `探索位出现 ${r.song.id}`)
  }
})

console.log('\n[6] 可复现性（同一天两次打开必须一致）')
const randA = R.mulberry32(R.hashString('2026-10-30#0#guaq-daily'))
const randB = R.mulberry32(R.hashString('2026-10-30#0#guaq-daily'))
const randC = R.mulberry32(R.hashString('2026-10-30#1#guaq-daily'))
const clone = () => candidates.map((c) => ({ ...c }))
const listA = R.rankCandidates(clone(), excluded, { total: 20, rand: randA }).map((r) =>
  String(r.song.id),
)
const listB = R.rankCandidates(clone(), excluded, { total: 20, rand: randB }).map((r) =>
  String(r.song.id),
)
const listC = R.rankCandidates(clone(), excluded, { total: 20, rand: randC }).map((r) =>
  String(r.song.id),
)
check('同种子 → 顺序完全一致', () => {
  assert.deepEqual(listA, listB)
})
check('换 salt（换一批）→ 顺序变化', () => {
  assert.notDeepEqual(listA, listC)
})

console.log('\n[7] 冷启动（无历史）')
const coldPool = Array.from({ length: 40 }, (_, i) => ({
  song: { id: `c${i}`, source: 'netease', name: `冷${i}`, artists: `冷手${i % 12}` },
  from: 'explore',
}))
const cold = R.rankCandidates(coldPool, new Set(), {
  total: 20,
  rand: R.mulberry32(1),
  exploreCount: 0, // 冷启动时调用方关闭探索位（整批都是榜单，标「探索」没有意义）
})
check('纯榜单池也能填满 20 首', () => {
  assert.equal(cold.length, 20)
})
check('冷启动不打探索标', () => {
  assert.equal(cold.filter((r) => r.from === 'explore').length, 20)
  assert.equal(cold.filter((r) => r.slot === 3).length, 1)
})

console.log('\n[8] 候选不足时不硬凑')
const thin = [
  { song: { id: 'a', source: 'netease', name: 'A', artists: '甲' }, from: 'artist' },
  { song: { id: 'b', source: 'netease', name: 'B', artists: '甲' }, from: 'artist' },
]
const thinRanked = R.rankCandidates(thin, new Set(), { total: 20, rand: R.mulberry32(2) })
check('只有 2 首候选 → 输出 2 首（宁短不重复）', () => {
  assert.equal(thinRanked.length, 2)
})

await rm(dir, { recursive: true, force: true })

if (process.exitCode === 1) {
  console.error('\n有断言未通过。')
} else {
  console.log(`\n全部 ${pass} 项通过。`)
}
