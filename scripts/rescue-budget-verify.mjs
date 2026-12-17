// 取源预算/预热/串行搜索的**时序**回归。
//
// 为什么必须跑时序而不是读代码：预算截断、预热迟到、串行短路这三件事都不会抛异常，
// 接错线的表现只有「慢」或「该跳的没跳」——静态阅读看不出，必须用可控耗时跑一遍。
//
// 用法：node scripts/rescue-budget-verify.mjs
import { build } from 'esbuild'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dir = join(process.cwd(), 'logs')
mkdirSync(dir, { recursive: true })
const entry = join(dir, '_budget-entry.ts')
const outfile = join(dir, '_budget-engine.mjs')

// 引擎不导出 playerState，靠一个一次性入口把它一起带出来（同一打包实例，状态是同一份）
writeFileSync(
  entry,
  `export * as engine from '../src/hooks/player/engine'\nexport { playerState } from '../src/hooks/player/state'\n`,
)

const MOCKS = {
  'mock:analyser': `
    export function ensureAudioGraph() { return Promise.resolve() }
    export function isElementWired() { return true }
    export function resetSpectrumSongState() {}
    export function audioContextState() { return 'running' }
    export function readEnergy() { return 0 }
    export function readSpectrumBars() { return [] }
  `,
  'mock:fx': `export const fxChain = { isBuilt: true, healthy: true, fadeOut() {}, fadeIn() {} }`,
  'mock:musicApi': `
    export function fetchSongUrl(song) { return globalThis.__fetch(song) }
    export function searchSongs(kw, source) { return globalThis.__search(kw, source) }
  `,
  'mock:lyric': `
    export function fetchLyrics() { return Promise.resolve([]) }
    export function parseLrc() { return [] }
  `,
  'mock:playStats': `
    export function pauseTrack() {}
    export function stopTrack() {}
    export function trackPlay() {}
    export function noteProgress() {}
  `,
  'mock:playEvents': `export function emitPlayFailure(e) { globalThis.__failures.push(e) }`,
  'mock:queueStore': `
    export function addToQueue() { return true }
    export function removeFromQueue() { return { removingCurrent: false, emptied: false } }
    export function removeManyFromQueue() { return { removingCurrent: false, emptied: false } }
    export function clearQueue() {}
    export function revalidatePendingNext() {}
  `,
  'mock:persistence': `
    export function saveQueue() {}
    export function saveVolume() {}
    export function saveMode() {}
    export function loadQueue() { return [] }
    export function loadVolume() { return 1 }
  `,
  'mock:prefetch': `
    export function schedulePrefetch() {}
    export function isPrefetchReady() { return false }
  `,
}

const ROUTES = {
  'src/hooks/player/analyser': 'mock:analyser',
  'src/lib/audio/fxChain': 'mock:fx',
  'src/lib/musicApi': 'mock:musicApi',
  'src/hooks/player/lyric': 'mock:lyric',
  'src/lib/playStats': 'mock:playStats',
  'src/lib/playEvents': 'mock:playEvents',
  'src/hooks/player/queueStore': 'mock:queueStore',
  'src/hooks/player/persistence': 'mock:persistence',
  'src/hooks/player/prefetch': 'mock:prefetch',
}

const stubPlugin = {
  name: 'stub',
  setup(b) {
    b.onResolve({ filter: /.*/ }, (args) => {
      const p = args.path.replace(/\\/g, '/')
      if (p.startsWith('mock:')) return { path: p, namespace: 'mock' }
      if (args.namespace !== 'file' && args.namespace !== '') return null
      const abs = join(args.resolveDir || process.cwd(), p).replace(/\\/g, '/')
      for (const [frag, ns] of Object.entries(ROUTES)) {
        if (abs.endsWith('/' + frag)) return { path: ns, namespace: 'mock' }
      }
      return null
    })
    b.onLoad({ filter: /.*/, namespace: 'mock' }, (args) => {
      const contents = MOCKS[args.path]
      if (!contents) return { errors: [{ text: `missing mock: ${args.path}` }] }
      return { contents, loader: 'js' }
    })
  },
}

await build({
  entryPoints: [entry],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node18',
  plugins: [stubPlugin],
  logLevel: 'silent',
  define: { 'import.meta.env.DEV': 'false' },
  outfile,
})

// ── 浏览器环境最小桩 ──
class FakeAudio extends EventTarget {
  constructor() {
    super()
    this.paused = true
    this.readyState = 4
    this.duration = 200
    this.currentTime = 0
    this.volume = 1
    this.preload = ''
    this._src = ''
  }
  get src() {
    return this._src
  }
  set src(v) {
    this._src = v
    this.paused = true
  }
  play() {
    this.paused = false
    return Promise.resolve()
  }
  pause() {
    this.paused = true
  }
  load() {}
  removeAttribute(n) {
    if (n === 'src') this._src = ''
  }
}
const w = globalThis
w.window = w
w.guaq = { isDesktop: false, onAudioHqReady: () => () => {} }
Object.defineProperty(globalThis, 'location', {
  value: { href: 'http://localhost:5173/', origin: 'http://localhost:5173' },
  writable: true,
  configurable: true,
})
w.Audio = FakeAudio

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const never = () => new Promise(() => {})

/** 每个用例都拿一份全新的模块实例（缓存破坏），避免队列/定时器互相污染 */
async function freshEngine(caseId) {
  const m = await import(pathToFileURL(outfile).href + `?case=${caseId}`)
  m.engine.setVolume(0.5)
  return m
}

const TARGET = {
  id: 2652647276,
  name: '我好想你 (苏打绿版)',
  artists: '苏打绿',
  duration: 329,
  source: 'netease',
}

// ── 用例 1：正常歌不该付出任何额外代价 ──
console.log('\n[用例 1] 正常歌（主链 50ms 命中）')
{
  const m = await freshEngine(1)
  let searchCalls = 0
  globalThis.__failures = []
  globalThis.__fetch = async () => {
    await sleep(50)
    return { url: '/api/audio?u=ok' }
  }
  globalThis.__search = async () => {
    searchCalls++
    return []
  }
  const t0 = Date.now()
  await m.engine.loadAndPlay({ ...TARGET }, [{ ...TARGET }], true)
  const cost = Date.now() - t0
  // 预热定时器 1.2s 才响；正常歌早就播上了，finally 会把它清掉
  await sleep(1500)
  check(`总耗时 ${cost}ms < 800ms`, cost < 800)
  check(`全程未触发救援搜索（searchCalls=${searchCalls}）`, searchCalls === 0)
  check('播放已开始', m.playerState.playing === true)
}

// ── 用例 2：preview-only → 预热 + 酷狗命中即止 + 10s 主链截断 ──
console.log('\n[用例 2] 主链永不返回 → 预热救援命中（期望 ≈10.4s）')
{
  const m = await freshEngine(2)
  const searches = []
  globalThis.__failures = []
  globalThis.__fetch = async (song) => {
    if (song.source === 'netease') return never() // 模拟「14s 才判 preview」
    await sleep(300)
    return { url: 'guaq-media://local?path=kugou.mp3' }
  }
  globalThis.__search = async (kw, source) => {
    searches.push({ kw, source, at: Date.now() - t0 })
    if (source === 'kugou') {
      await sleep(200)
      return [
        { id: 'live', name: '我好想你 (Live)', artists: '苏打绿', duration: 325, source: 'kugou' },
        { id: 'hit', name: '我好想你', artists: '苏打绿', duration: 329, source: 'kugou' },
      ]
    }
    return []
  }
  const t0 = Date.now()
  await m.engine.loadAndPlay({ ...TARGET }, [{ ...TARGET }], true)
  const cost = Date.now() - t0
  const kugou = searches.find((s) => s.source === 'kugou')
  const tencent = searches.find((s) => s.source === 'tencent')
  console.log('  搜索调用：', JSON.stringify(searches))
  check(
    `预热搜索在 1.2s 后发起（实测 ${kugou?.at}ms）`,
    !!kugou && kugou.at >= 1100 && kugou.at <= 2000,
  )
  check('关键词是裸曲名（不含「(苏打绿版)」）', kugou?.kw === '我好想你 苏打绿')
  check('酷狗命中后不再搜腾讯（串行短路）', !tencent)
  check(`主链被 10s 预算截断，总耗时 ${cost}ms ∈ [10200, 12500]`, cost >= 10200 && cost <= 12500)
  check('救援命中的是 329s 原版而非 Live 版', m.playerState.currentSong?.id === 'hit')
  check('来源已切到酷狗', m.playerState.currentSong?.source === 'kugou')
  check('播放已开始', m.playerState.playing === true)
}

// 队列里必须多放一首「未试过」的歌：队列只剩一首时，引擎会走「整个队列都找不到音源」
// 分支（既有行为），那条提示会盖掉具体的失败原因，测不到 timeout 文案。
const OTHER = { id: 99001, name: '另一首', artists: '某人', duration: 200, source: 'netease' }
const withOther = () => [{ ...TARGET }, { ...OTHER }]
/** 失败原因可能落在 error（无处可去）或 notice（已跳过）上，两处都看 */
const failureText = (m) => `${m.playerState.error || ''} ${m.playerState.notice || ''}`

// ── 用例 3：救援也没有候选 → 主链耗尽后快速失败 ──
console.log('\n[用例 3] 主链超时 + 救援无候选 → 报超时')
{
  const m = await freshEngine(3)
  globalThis.__failures = []
  globalThis.__fetch = async () => never()
  globalThis.__search = async () => []
  const t0 = Date.now()
  await m.engine.loadAndPlay({ ...TARGET }, withOther(), true)
  const cost = Date.now() - t0
  check(`总耗时 ${cost}ms ∈ [9900, 12000]（主链 10s 预算）`, cost >= 9900 && cost <= 12000)
  check(
    '提示的是「超时」而非「没有免费音源」',
    /超时/.test(failureText(m)),
    `实际：${failureText(m)}`,
  )
  check('没有开始播放这首', m.playerState.playing === false)
}

// ── 用例 4：救援有候选但取源挂起 → 总预算 16s 兜底 ──
console.log('\n[用例 4] 救援取源挂起 → 16s 总预算截断')
{
  const m = await freshEngine(4)
  globalThis.__failures = []
  globalThis.__fetch = async () => never()
  globalThis.__search = async () => [
    { id: 'hit', name: '我好想你', artists: '苏打绿', duration: 329, source: 'kugou' },
  ]
  const t0 = Date.now()
  await m.engine.loadAndPlay({ ...TARGET }, withOther(), true)
  const cost = Date.now() - t0
  check(`总耗时 ${cost}ms ∈ [15500, 17200]`, cost >= 15500 && cost <= 17200)
  check('提示的是「超时」', /超时/.test(failureText(m)), `实际：${failureText(m)}`)
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
