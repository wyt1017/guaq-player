// 跨平台救援匹配规则回归：用**真实上游搜索结果**验证「哪一条才是用户点的那首歌」。
//
// 为什么必须单独验证：第三方搜索永不返回空，匹配写松就会播错歌——用户听到的是
// 别人的翻唱/伴奏/Live，比「播不了」更难被发现。这一层是纯函数（src/hooks/player/rescue.ts），
// 所以能脱离播放引擎直接跑真实数据。
//
// 用法：node scripts/rescue-verify.mjs
import { build } from 'esbuild'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createServer } from 'vite'

let pass = 0
let fail = 0

function check(name, ok, detail = '') {
  if (ok) {
    pass++
    console.log(`  ✓ ${name}`)
  } else {
    fail++
    console.log(`  ✗ ${name}${detail ? `\n      ${detail}` : ''}`)
  }
}

// ── 1. 把纯函数打包出来（它是 TS，Node 不能直接 import）──
const dir = join(process.cwd(), 'logs')
mkdirSync(dir, { recursive: true })
const outfile = join(dir, 'rescue-match.mjs')
await build({
  entryPoints: ['src/hooks/player/rescue.ts'],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node18',
  outfile,
  logLevel: 'silent',
})
const { pickRescueCandidates } = await import(pathToFileURL(outfile).href)

// ── 2. 合成用例：把「已知容易播错」的形态各钉一条 ──
console.log('\n[合成用例] 版本甄别')
const target = { id: 1, name: '晴天', artists: '周杰伦', duration: 269, source: 'netease' }
const synth = [
  { id: 'a', name: '晴天 (钢琴版)', artists: '周杰伦', duration: 269, source: 'kugou' },
  { id: 'b', name: '晴天 (KTV版伴奏)', artists: '周杰伦', duration: 268, source: 'kugou' },
  { id: 'c', name: '晴天', artists: '周杰伦', duration: 150, source: 'kugou' }, // 串烧/剪辑
  { id: 'd', name: '晴天', artists: '周杰伦', duration: 272, source: 'kugou' },
  { id: 'e', name: '晴天', artists: '五月天', duration: 269, source: 'tencent' },
  { id: 'f', name: '晴天 (Live)', artists: '周杰伦', duration: 269, source: 'kugou' },
]
const pickedSynth = pickRescueCandidates(target, synth, 3)
check(
  '只留下原曲（271~273s）',
  pickedSynth.length === 1 && pickedSynth[0].id === 'd',
  `实际：${JSON.stringify(pickedSynth.map((s) => [s.id, s.name, s.duration]))}`,
)

const liveTarget = {
  id: 9,
  name: '我好想你 (Live)',
  artists: '苏打绿',
  duration: 325,
  source: 'netease',
}
const livePool = [
  { id: 'x', name: '我好想你', artists: '苏打绿', duration: 329, source: 'kugou' },
  { id: 'y', name: '我好想你 (Live)', artists: '苏打绿', duration: 325, source: 'kugou' },
]
const pickedLive = pickRescueCandidates(liveTarget, livePool, 3)
check(
  '目标本身是 Live 时不否决 Live 候选',
  pickedLive.length === 2 && pickedLive[0].id === 'y',
  `实际：${JSON.stringify(pickedLive.map((s) => [s.id, s.name, s.duration]))}`,
)

const noDurTarget = {
  id: 3,
  name: '起风了',
  artists: '买辣椒也用券',
  duration: 325,
  source: 'netease',
}
const noDurPool = [
  { id: 'm', name: '起风了', artists: '买辣椒也用券', duration: undefined, source: 'tencent' },
  { id: 'n', name: '起风了', artists: '买辣椒也用券', duration: 325, source: 'kugou' },
]
const pickedNoDur = pickRescueCandidates(noDurTarget, noDurPool, 3)
check(
  '缺时长的候选排在时长吻合之后（腾讯搜索普遍不带 duration）',
  pickedNoDur.length === 2 && pickedNoDur[0].id === 'n',
  `实际：${JSON.stringify(pickedNoDur.map((s) => [s.id, s.duration]))}`,
)

// ── 3. 真实用例：本次故障曲目 ──
console.log('\n[真实上游] 我好想你 (苏打绿版)')
const vite = await createServer({
  configFile: false,
  root: process.cwd(),
  logLevel: 'silent',
  server: { middlewareMode: true, hmr: false },
})
const { handleMusicRequest } = await vite.ssrLoadModule('/server/music.ts')

async function search(server, keyword) {
  const res = await handleMusicRequest(
    new URLSearchParams({ server, type: 'search', id: keyword, limit: '20' }),
  )
  const body = JSON.parse(await res.text())
  if (!Array.isArray(body)) return []
  return body.map((s) => ({
    id: s.id,
    name: String(s.name || ''),
    artists: Array.isArray(s.artist) ? s.artist.join(', ') : String(s.artist || ''),
    duration: Number(s.duration) > 0 ? Number(s.duration) : undefined,
    source: server,
  }))
}

const real = {
  id: '2652647276',
  name: '我好想你 (苏打绿版)',
  artists: '苏打绿',
  duration: 329,
  source: 'netease',
}
const pool = [
  ...(await search('kugou', '我好想你 苏打绿')),
  ...(await search('tencent', '我好想你 苏打绿')),
]
console.log(`  上游候选池 ${pool.length} 条（kugou + tencent）`)
const picked = pickRescueCandidates(real, pool, 3)
console.log(
  '  选中：',
  picked.map((s) => `${s.source}:${s.id} ${s.name} ${s.duration ?? '?'}s`).join('\n          ') ||
    '(无)',
)
check('能在真实候选池里选中 329s 原版', picked.length > 0 && picked[0].duration === 329)
// 断言用「朴素子串」而不是复用实现里的正则：共用同一份规则时，正则写漏了
// 断言也会跟着漏（实测踩过——`dj\s*版` 放过「DJ Vins版」，两边都没报）。
const BAD_WORDS = [
  'live',
  '现场',
  '演唱会',
  '翻唱',
  'cover',
  'remix',
  'dj',
  '伴奏',
  '纯音乐',
  'instrumental',
  'karaoke',
]
const looksWrongVersion = (name) => BAD_WORDS.some((w) => name.toLowerCase().includes(w))
check(
  '没有选中 Live / 翻唱 / DJ 等版本',
  picked.every((s) => !looksWrongVersion(s.name)),
  `实际：${JSON.stringify(picked.map((s) => s.name))}`,
)
check(
  '没有选中时长明显不符的条目',
  picked.every((s) => !s.duration || Math.abs(s.duration - 329) <= 5),
)

// 关键词用裸名（engine 侧拼的），确认裸名搜索能召回
const barePool = [...(await search('kugou', '我好想你 苏打绿'))]
check(
  '裸名关键词（去掉「(苏打绿版)」）召回非空',
  barePool.length > 0,
  `kugou 返回 ${barePool.length} 条`,
)

await vite.close()

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
