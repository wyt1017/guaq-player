// 歌曲间淡入淡出验证：把 src/hooks/player/engine.ts 搬进 Node，用可控假 <audio>
// 与可控 fxChain，断言「结尾前预淡出」的时序与全部反向路径。
//
// 为什么需要它：预淡出是一段**随时间窗口触发**的逻辑，错了不会抛异常——
// 「该淡出时没淡」「拖回去没撤销」「换歌后标记没复位」这三种失效都表现为
// 「听感不对但代码看起来是对的」，静态读不出来。
//
// 与 playback-race-verify.mjs 的分工：那份把 crossfade 锁死为 0，专测并发；
// 这份专测淡入淡出时序。两份互补，不重叠。
//
// 用法：node scripts/crossfade-verify.mjs      （或 npm run crossfade:verify）
import { build } from 'esbuild'
import { mkdirSync } from 'node:fs'
import { join, resolve as resolvePath } from 'node:path'
import { pathToFileURL } from 'node:url'

const MOCKS = {
  'mock:analyser': `
    export function ensureAudioGraph(a) { return Promise.resolve() }
    export function isElementWired(a) { return globalThis.__wired.has(a) }
    export function resetSpectrumSongState() {}
    export function audioContextState() { return 'running' }
    export function readEnergy() { return 0 }
    export function readSpectrumBars() { return [] }
  `,
  'mock:fx': `
    export const fxChain = {
      isBuilt: true,
      healthy: true,
      fadeOut(s) { globalThis.__fx.push({ fn: 'fadeOut', s }) },
      fadeIn(s) { globalThis.__fx.push({ fn: 'fadeIn', s }) },
    }
  `,
  'mock:musicApi': `
    export function fetchSongUrl(song) {
      return new Promise((resolve) => globalThis.__fetchPending.push({ song, resolve }))
    }
    export function fetchSimilarSongs() { return Promise.resolve([]) }
    export function searchSongs() { return Promise.resolve([]) }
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
  'mock:queueStore': `
    export function addToQueue() { return true }
    export function insertPlayNext() {}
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
  // 这份脚本要的就是「开着淡入淡出」，所以值由测试逐例控制
  'mock:crossfade': `
    export function getCrossfade() { return globalThis.__crossfade ?? 0 }
    export function setCrossfade(v) { globalThis.__crossfade = v }
    export function useCrossfade() { return { seconds: globalThis.__crossfade ?? 0, setCrossfade } }
    export const CROSSFADE_MIN = 0
    export const CROSSFADE_MAX = 8
  `,
  'mock:playEvents': `
    export function emitPlayFailure() {}
  `,
}

const ROUTES = {
  'src/hooks/player/analyser': 'mock:analyser',
  'src/lib/audio/fxChain': 'mock:fx',
  'src/lib/musicApi': 'mock:musicApi',
  'src/hooks/player/lyric': 'mock:lyric',
  'src/lib/playStats': 'mock:playStats',
  'src/hooks/player/queueStore': 'mock:queueStore',
  'src/hooks/player/persistence': 'mock:persistence',
  'src/hooks/player/prefetch': 'mock:prefetch',
  'src/hooks/useCrossfade': 'mock:crossfade',
  'src/lib/playEvents': 'mock:playEvents',
}

const stubPlugin = {
  name: 'stub',
  setup(b) {
    b.onResolve({ filter: /.*/ }, (args) => {
      const p = args.path.replace(/\\/g, '/')
      if (p.startsWith('mock:')) return { path: p, namespace: 'mock' }
      if (args.namespace !== 'file' && args.namespace !== '') return null
      const abs = resolvePath(args.resolveDir || process.cwd(), p).replace(/\\/g, '/')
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

const dir = join(process.cwd(), 'logs')
mkdirSync(dir, { recursive: true })
const outfile = join(dir, 'crossfade-engine.mjs')
await build({
  entryPoints: ['src/hooks/player/engine.ts'],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node18',
  plugins: [stubPlugin],
  logLevel: 'silent',
  // Node 里没有 import.meta.env，必须显式 define，否则 engine 顶部读 DEV 就崩
  define: { 'import.meta.env.DEV': 'false' },
  outfile,
})

// ── 定时器 ──
let now = 0
let timerSeq = 1
let timers = []
const realSetTimeout = globalThis.setTimeout

function installTimers() {
  now = 0
  timerSeq = 1
  timers = []
  globalThis.setTimeout = (fn, ms = 0, ...args) => {
    const id = timerSeq++
    timers.push({ id, at: now + ms, fn, args })
    return id
  }
  globalThis.clearTimeout = (id) => {
    timers = timers.filter((t) => t.id !== id)
  }
}

function advance(ms) {
  const target = now + ms
  for (;;) {
    const due = timers.filter((t) => t.at <= target).sort((a, b) => a.at - b.at)[0]
    if (!due) break
    timers = timers.filter((t) => t !== due)
    now = due.at
    due.fn(...(due.args ?? []))
  }
  now = target
}

// ── 假音频元素 ──
let audios = []
let pendingPlays = []
let fetchPending = []
let wiredSet = new Set()

class FakeAudio extends EventTarget {
  constructor() {
    super()
    this.paused = true
    this.readyState = 4
    this.duration = 180
    this.currentTime = 0
    this.volume = 1
    this.preload = ''
    this._src = ''
    this._plays = []
    this.playCalls = 0
    audios.push(this)
  }
  get src() {
    return this._src
  }
  set src(v) {
    this._src = v
    this.paused = true
    this.readyState = 4
    this.currentTime = 0
    this._abortPlays('src-replaced')
  }
  play() {
    this.playCalls++
    if (!this._src) {
      return Promise.reject(Object.assign(new Error('no src'), { name: 'NotSupportedError' }))
    }
    this.paused = false
    const rec = { audio: this }
    const p = new Promise((res) => {
      rec.resolve = res
    })
    this._plays.push(rec)
    pendingPlays.push(rec)
    return p
  }
  pause() {
    this.paused = true
    this._abortPlays('paused')
  }
  load() {
    if (!this._src) this.readyState = 0
    this._abortPlays('load')
  }
  removeAttribute(name) {
    if (name === 'src') {
      this._src = ''
      this.paused = true
    }
  }
  _abortPlays(reason) {
    const list = this._plays.splice(0)
    for (const r of list) {
      const i = pendingPlays.indexOf(r)
      if (i >= 0) pendingPlays.splice(i, 1)
      if (r.reject) r.reject(Object.assign(new Error(reason), { name: 'AbortError' }))
    }
  }
  /** 模拟一次 timeupdate（引擎的预淡出判定就挂在这个事件上） */
  tick(t) {
    this.currentTime = t
    this.dispatchEvent(new Event('timeupdate'))
  }
}

const w = globalThis
w.window = w
w.guaq = {
  isDesktop: true,
  onAudioHqReady() {
    return () => {}
  },
}
Object.defineProperty(globalThis, 'location', {
  value: { href: 'http://localhost:5173/', origin: 'http://localhost:5173' },
  writable: true,
  configurable: true,
})
w.Audio = FakeAudio

const flush = async (n = 8) => {
  for (let i = 0; i < n; i++) await Promise.resolve()
}

const SONGS = [
  { id: 1000, name: 'S0', artists: 'A0', duration: 180, source: 'netease' },
  { id: 1001, name: 'S1', artists: 'A1', duration: 180, source: 'netease' },
]

let passed = 0
let failed = 0
function check(label, cond, extra = '') {
  if (cond) {
    passed++
    console.log(`  ✓ ${label}`)
  } else {
    failed++
    console.log(`  ✗ ${label}${extra ? ` —— ${extra}` : ''}`)
  }
}

/** 起播一首：走完 取源 → 建图 → play 结算，返回 engine 与活跃 deck */
async function boot(tag, crossfade) {
  installTimers()
  audios = []
  pendingPlays = []
  fetchPending = []
  wiredSet = new Set()
  globalThis.__fetchPending = fetchPending
  globalThis.__wired = wiredSet
  globalThis.__fx = []
  globalThis.__crossfade = crossfade
  const engine = await import(pathToFileURL(outfile).href + `?case=${tag}`)
  engine.setVolume(0.8)
  engine.loadAndPlay(SONGS[0], SONGS, true).catch(() => {})
  await flush()
  fetchPending.shift().resolve({ url: 'guaq-media://local?path=1000.mp3' })
  await flush()
  wiredSet.add(audios[audios.length - 1])
  await flush()
  const rec = pendingPlays.shift()
  rec?.resolve()
  await flush()
  return engine
}

const activeDeck = () => audios.find((a) => a._src && !a.paused) ?? audios[audios.length - 1]
const fadeOuts = () => globalThis.__fx.filter((c) => c.fn === 'fadeOut')
const fadeIns = () => globalThis.__fx.filter((c) => c.fn === 'fadeIn')

console.log('歌曲间淡入淡出')

// 1) 关闭时零行为变化
{
  const engine = await boot('off', 0)
  const a = activeDeck()
  a.tick(175) // 剩 5 秒
  a.tick(179)
  check('crossfade=0：不触发任何预淡出', fadeOuts().length === 0, `实际 ${fadeOuts().length} 次`)
  engine.stopAudio?.()
}

// 2) 开启后进入窗口才淡出
{
  const engine = await boot('on', 4)
  const a = activeDeck()
  a.tick(170) // 剩 10 秒 > 4
  check('剩 10 秒（>4）时不淡出', fadeOuts().length === 0, `实际 ${fadeOuts().length} 次`)
  a.tick(176) // 剩 4 秒 = 窗口边界
  const fo = fadeOuts()
  check('剩 4 秒进入窗口触发一次 fadeOut', fo.length === 1, `实际 ${fo.length} 次`)
  check('淡出时长等于剩余时间', fo.length === 1 && Math.abs(fo[0].s - 4) < 1e-6, `实际 ${fo[0]?.s}`)
  // 3) 幂等
  a.tick(177)
  a.tick(178)
  a.tick(179)
  check('窗口内多次 timeupdate 只淡出一次', fadeOuts().length === 1, `实际 ${fadeOuts().length} 次`)
  engine.stopAudio?.()
}

// 4) 拖回前面必须撤销
{
  const engine = await boot('seek-back', 4)
  const a = activeDeck()
  a.tick(177) // 剩 3 秒，已淡出
  check('已触发预淡出', fadeOuts().length === 1)
  a.tick(100) // 用户拖回前面，剩 80 秒
  check('拖回前面后撤销淡出（抬回增益）', fadeIns().length >= 1, `fadeIn ${fadeIns().length} 次`)
  // 再次进入窗口应能重新淡出
  a.tick(177)
  check('重新进入窗口可再次淡出', fadeOuts().length === 2, `实际 ${fadeOuts().length} 次`)
  engine.stopAudio?.()
}

// 5) 单曲循环不预淡出
{
  const engine = await boot('loop', 4)
  engine.setMode('loop')
  const a = activeDeck()
  a.tick(177)
  check('loop 模式不预淡出', fadeOuts().length === 0, `实际 ${fadeOuts().length} 次`)
  engine.stopAudio?.()
}

// 6) duration 非有限值不预淡出
{
  const engine = await boot('nan-duration', 4)
  const a = activeDeck()
  a.duration = Number.POSITIVE_INFINITY
  a.tick(177)
  check('duration=Infinity 不预淡出', fadeOuts().length === 0, `实际 ${fadeOuts().length} 次`)
  a.duration = Number.NaN
  a.tick(177)
  check('duration=NaN 不预淡出', fadeOuts().length === 0, `实际 ${fadeOuts().length} 次`)
  a.duration = 0
  a.tick(177)
  check('duration=0 不预淡出', fadeOuts().length === 0, `实际 ${fadeOuts().length} 次`)
  engine.stopAudio?.()
}

// 7) 换歌后标记复位
{
  const engine = await boot('switch', 4)
  const a = activeDeck()
  a.tick(177)
  check('第一首已预淡出', fadeOuts().length === 1)
  // 手动切到第二首
  engine.loadAndPlay(SONGS[1], SONGS, true).catch(() => {})
  await flush()
  fetchPending.shift().resolve({ url: 'guaq-media://local?path=1001.mp3' })
  await flush()
  wiredSet.add(audios[audios.length - 1])
  await flush()
  pendingPlays.shift()?.resolve()
  await flush()
  check(
    '手动切歌用 crossfade 时长淡出旧歌',
    fadeOuts().some((c) => Math.abs(c.s - 4) < 1e-6),
    JSON.stringify(fadeOuts()),
  )
  const b = activeDeck()
  globalThis.__fx = []
  b.tick(177)
  check(
    '新歌进入窗口能重新预淡出（标记已复位）',
    fadeOuts().length === 1,
    `实际 ${fadeOuts().length} 次`,
  )
  engine.stopAudio?.()
}

// 8) 手动切歌的淡出/淡入时长跟随设定
{
  const engine = await boot('manual-fade', 6)
  globalThis.__fx = []
  engine.loadAndPlay(SONGS[1], SONGS, true).catch(() => {})
  await flush()
  fetchPending.shift().resolve({ url: 'guaq-media://local?path=1001.mp3' })
  await flush()
  wiredSet.add(audios[audios.length - 1])
  await flush()
  pendingPlays.shift()?.resolve()
  await flush()
  check(
    '切歌淡出时长 = 设定值 6s',
    fadeOuts().some((c) => Math.abs(c.s - 6) < 1e-6),
    JSON.stringify(fadeOuts()),
  )
  check(
    '切歌淡入时长 = 设定值 6s',
    fadeIns().some((c) => Math.abs(c.s - 6) < 1e-6),
    JSON.stringify(fadeIns()),
  )
  engine.stopAudio?.()
}

// 9) 关闭时切歌保持原 200ms / 0.3s
{
  const engine = await boot('manual-default', 0)
  globalThis.__fx = []
  engine.loadAndPlay(SONGS[1], SONGS, true).catch(() => {})
  await flush()
  fetchPending.shift().resolve({ url: 'guaq-media://local?path=1001.mp3' })
  await flush()
  wiredSet.add(audios[audios.length - 1])
  await flush()
  pendingPlays.shift()?.resolve()
  await flush()
  check(
    'crossfade=0 时淡出仍是 0.2s',
    fadeOuts().some((c) => Math.abs(c.s - 0.2) < 1e-6),
    JSON.stringify(fadeOuts()),
  )
  check(
    'crossfade=0 时淡入仍是 0.3s',
    fadeIns().some((c) => Math.abs(c.s - 0.3) < 1e-6),
    JSON.stringify(fadeIns()),
  )
  engine.stopAudio?.()
}

// 10) 预淡出不得早于歌曲开始（窗口判定用真实剩余时间）
{
  const engine = await boot('short-song', 8)
  const a = activeDeck()
  a.duration = 6 // 短于 crossfade
  a.tick(1) // 剩 5 秒 < 8
  const fo = fadeOuts()
  check('短歌一开播就进入窗口', fo.length === 1, `实际 ${fo.length} 次`)
  check(
    '淡出时长取剩余时间而非设定值',
    fo.length === 1 && Math.abs(fo[0].s - 5) < 1e-6,
    `实际 ${fo[0]?.s}`,
  )
  engine.stopAudio?.()
}

globalThis.setTimeout = realSetTimeout

console.log(`\n${failed === 0 ? '✓' : '✗'} ${passed} 通过 / ${failed} 失败`)
process.exit(failed === 0 ? 0 : 1)
