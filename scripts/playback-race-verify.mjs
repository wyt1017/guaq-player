// 播放并发验证：把 src/hooks/player/engine.ts 的 deck 状态机搬进 Node，
// 用可控的假 <audio> / 可控取源时序，随机交错执行「点歌 / 下一曲 / 暂停 / 播放 /
// 自然播完 / 加载失败 / 定时器推进」，检测是否出现「两个 deck 同时出声」。
//
// 为什么需要它：双 deck + 淡出延时停止 + 多次 await 的模型里，接线错误不会抛异常，
// 只会「听起来像两首歌一起放」。静态读代码很难覆盖时序，必须可复现地跑。
//
// 用法：node scripts/playback-race-verify.mjs [轮数]
import { build } from 'esbuild'
import { mkdirSync } from 'node:fs'
import { join, resolve as resolvePath } from 'node:path'
import { pathToFileURL } from 'node:url'

const ROUNDS = Number(process.argv[2] ?? 400)

// ── 打包：真实 types/state + 其余依赖全部替换为可控桩 ──
const MOCKS = {
  'mock:analyser': `
    export function ensureAudioGraph(a) {
      return new Promise((res) => globalThis.__graphPending.push({ a, res }))
    }
    export function isElementWired(a) { return globalThis.__wired.has(a) }
    export function resetSpectrumSongState() {}
    export function audioContextState() { return 'running' }
    export function readEnergy() { return 0 }
    export function readSpectrumBars() { return [] }
  `,
  'mock:fx': `
    export const fxChain = { isBuilt: true, healthy: true, fadeOut() {}, fadeIn() {} }
  `,
  'mock:musicApi': `
    export function fetchSongUrl(song) {
      if (globalThis.__traceFetch) console.log('[mock] fetchSongUrl', song && song.id, 'queue=', globalThis.__fetchPending && globalThis.__fetchPending.length)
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
  // 队列数据层**不打桩**：它依赖的 persistence 已在上面桩掉，其余是纯数据变更。
  // 删除在播曲的续播目标（pendingNext / pendingRandom）必须由真实 queueStore 写出 ——
  // 打桩的话只能验「引擎有没有停播」，验不了「播完是否按约定接上下一首」。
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
  // 歌曲间淡入淡出：这里**锁死为 0（关闭）**。
  // 为什么必须显式打桩而不是让真实模块被打包：真实 useCrossfade 读 localStorage，
  // 在 Node 里靠 catch 兜底才回落到 0——依赖异常兜底太脆，一旦实现变化就会静默
  // 变成「开着 8s 淡出」，而本脚本的并发判定只等 300ms（见 checkStable 注释），
  // 淡出窗口被拉长后会大面积误报。默认关闭 = 本脚本的原有判定口径完全不变。
  // 开启态的时序由 scripts/crossfade-verify.mjs 单独覆盖。
  'mock:crossfade': `
    export function getCrossfade() { return 0 }
    export function setCrossfade() {}
    export function useCrossfade() { return { seconds: 0, setCrossfade } }
    export const CROSSFADE_MIN = 0
    export const CROSSFADE_MAX = 8
  `,
}

// esbuild 的 onResolve 拿到的是 import 声明里的**原文**（'./analyser' / '../../lib/musicApi'）
// 且不带扩展名，所以必须先用 resolveDir 拼成绝对路径再比对。直接用绝对路径 + .ts
// 去 endsWith 会一个都命不中，结果是真实模块被打包进来、测试静默空跑（踩过一次）。
const ROUTES = {
  'src/hooks/player/analyser': 'mock:analyser',
  'src/lib/audio/fxChain': 'mock:fx',
  'src/lib/musicApi': 'mock:musicApi',
  'src/hooks/player/lyric': 'mock:lyric',
  'src/lib/playStats': 'mock:playStats',
  // queueStore 刻意不桩（见上方说明）：删除在播曲的续播约定必须由真实数据层写出
  'src/hooks/player/persistence': 'mock:persistence',
  'src/hooks/player/prefetch': 'mock:prefetch',
  'src/hooks/useCrossfade': 'mock:crossfade',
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

// 产物写在项目 logs/ 下（系统临时目录在受限环境不可写）
const dir = join(process.cwd(), 'logs')
mkdirSync(dir, { recursive: true })
const outfile = join(dir, 'playback-race-engine.mjs')
// 第二份构建打开 DEVDEF，专门验证「HMR 换代清理」：网页端多首歌停不下来的根因就在这条路径，
// 而它在默认构建（DEV=false）里是死代码。
const devOutfile = join(dir, 'playback-race-engine-dev.mjs')

const buildOpts = {
  // 入口用 stdin 转发：除引擎本身外还要导出 playerState —— 引擎不导出状态，
  // 而「取源中 / 状态复位」这类用例必须直接断言 loadingUrlId 等字段。
  stdin: {
    contents: `export * from './src/hooks/player/engine'
export { playerState } from './src/hooks/player/state'`,
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node18',
  plugins: [stubPlugin],
  logLevel: 'silent',
  // Node 里没有 import.meta.env，必须显式 define，否则 engine 顶部读 DEV 就崩
  define: { 'import.meta.env.DEV': 'false' },
}
await build({ ...buildOpts, outfile })
await build({
  ...buildOpts,
  outfile: devOutfile,
  define: { 'import.meta.env.DEV': 'true' },
})

// ── 假定时器（引擎用 setTimeout 做淡出收尾 / 自动跳歌延迟）──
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
let graphPending = []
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
    // 真实 Chromium：对已缓冲媒体（readyState≥3）play() 会立即开始出声，
    // promise 只是「已开始播放」的确认。这一时刻就是孤儿 deck 的诞生点，
    // 所以必须立刻把 paused 置 false —— 否则会漏掉「play 了但没人 settle」的情况。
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
}

function settlePlay(rec) {
  const i = pendingPlays.indexOf(rec)
  if (i >= 0) pendingPlays.splice(i, 1)
  rec.resolve()
  return true
}

function playingNow() {
  return audios.filter((a) => !a.paused && a._src)
}

// ── 全局环境 ──
const w = globalThis
w.window = w
w.guaq = {
  isDesktop: true,
  onAudioHqReady(cb) {
    globalThis.__hqCb = cb
    return () => {
      if (globalThis.__hqCb === cb) globalThis.__hqCb = null
    }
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

const SONGS = Array.from({ length: 6 }, (_, i) => ({
  id: 1000 + i,
  name: `S${i}`,
  artists: `A${i}`,
  duration: 180,
  source: 'netease',
}))

function mulberry32(a) {
  return function () {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function report(seed, log, detail) {
  console.log(`\n✗ seed=${seed} 出现并发播放（${detail}）`)
  console.log('  动作序列：')
  log.forEach((l, i) => console.log(`   ${String(i).padStart(3)} ${l}`))
  console.log(
    '  deck 状态：',
    audios.map((a, i) => `#${i} paused=${a.paused} src=${a._src || '-'} playCalls=${a.playCalls}`),
  )
}

async function runSeed(seed) {
  installTimers()
  audios = []
  pendingPlays = []
  fetchPending = []
  graphPending = []
  wiredSet = new Set()
  globalThis.__fetchPending = fetchPending
  globalThis.__graphPending = graphPending
  globalThis.__wired = wiredSet
  globalThis.__hqCb = null

  const engine = await import(pathToFileURL(outfile).href + `?seed=${seed}`)
  engine.setVolume(0.8)
  const rand = mulberry32(seed)
  const log = []

  const pick = (arr) => arr[Math.floor(rand() * arr.length)]
  const songOf = (rec) => SONGS.find((s) => String(s.id) === String(rec.song.id)) ?? rec.song

  // 淡出是设计内行为：切歌后旧 deck 会继续响 ≤200ms。所以并发判定必须放在
  // 「淡出窗口已过去」的时刻（推进 ≥300ms 后）——否则每次正常切歌都会误报。
  let sinceAdvance = 0
  const checkStable = () => {
    const bad = playingNow()
    if (bad.length > 1) {
      report(seed, log, `${bad.length} 个 deck 同时出声（淡出窗口后仍并存）`)
      return false
    }
    return true
  }

  for (let step = 0; step < 60; step++) {
    const r = rand()
    if (r < 0.16) {
      const s = pick(SONGS)
      log.push(`loadAndPlay(${s.name}, list)`)
      engine.loadAndPlay(s, SONGS, rand() < 0.5)
    } else if (r < 0.22) {
      log.push('next()')
      engine.next()
    } else if (r < 0.26) {
      log.push('prev()')
      engine.prev()
    } else if (r < 0.32) {
      log.push('toggle()')
      engine.toggle()
    } else if (r < 0.38) {
      log.push('pause()')
      engine.pause()
    } else if (r < 0.46 && fetchPending.length) {
      const rec = fetchPending.shift()
      const ok = rand() < 0.82
      log.push(`取源 ${songOf(rec).name} → ${ok ? '成功' : '失败'}`)
      rec.resolve(
        ok
          ? { url: `guaq-media://local?path=${rec.song.id}.mp3` }
          : { url: null, reason: 'missing' },
      )
    } else if (r < 0.56 && graphPending.length) {
      const rec = graphPending.shift()
      // 真实环境里 AudioContext 可能还没 running，ensureAudioGraph 会提前返回、
      // 元素保持原生输出 —— 这里按比例模拟「未接线」的 deck。
      if (rand() < 0.75) wiredSet.add(rec.a)
      log.push(`建图 ${rec.a.src || '-'} → ${wiredSet.has(rec.a) ? '已接线' : '未接线(原生输出)'}`)
      rec.res()
    } else if (r < 0.72 && pendingPlays.length) {
      const rec = pick(pendingPlays)
      log.push(`play() 结算 ${rec.audio.src || '-'} → ${settlePlay(rec) ? '成功' : '缺源失败'}`)
    } else if (r < 0.84) {
      // 自然播完：在当前活跃元素上派发 ended
      const live = playingNow()
      const target = live[live.length - 1] ?? audios[0]
      if (target) {
        log.push(`ended(${target.src || '-'})`)
        target.paused = true
        target.dispatchEvent(new Event('ended'))
      }
    } else if (r < 0.9) {
      const target = pick(audios) ?? null
      if (target) {
        log.push(`error(${target.src || '-'})`)
        target.dispatchEvent(new Event('error'))
      }
    } else {
      const ms = pick([0, 20, 200, 240, 2700])
      log.push(`advance(${ms}ms)`)
      advance(ms)
      sinceAdvance += ms
    }

    await flush()

    // 每 12 步强制把时间推过淡出窗口，保证「持续并存」一定被抓到
    if (step % 12 === 11) {
      advance(400)
      sinceAdvance += 400
    }
    if (sinceAdvance >= 300) {
      sinceAdvance = 0
      if (!checkStable()) return false
    }
  }

  // 收尾：把剩余异步都放行，再检查一次
  for (let i = 0; i < 8; i++) {
    while (fetchPending.length)
      fetchPending.shift().resolve({ url: 'guaq-media://local?path=x.mp3' })
    while (graphPending.length) graphPending.shift().res()
    while (pendingPlays.length) settlePlay(pendingPlays[0])
    await flush()
  }
  advance(5000)
  await flush()
  const bad = playingNow()
  if (bad.length > 1) {
    report(seed, log, `收尾后 ${bad.length} 个 deck 同时出声`)
    return false
  }
  return true
}

let failed = 0

// ── 专项用例：淡出释放的边界条件 ──
// 随机时序很难稳定命中「元素未接线」这条分支，但它是真实存在的：
// AudioContext 首次还没 running 时 ensureAudioGraph 会提前返回，元素走原生输出，
// fxChain.fadeOut 对它完全无效。若仍按 200ms 延迟停，旧歌会**满音量**和新歌重叠。
let caseFailed = 0
function check(name, cond, detail = '') {
  if (cond) {
    console.log(`  ✓ ${name}${detail ? `  ${detail}` : ''}`)
    return true
  }
  console.log(`  ✗ ${name}  ${detail}`)
  caseFailed++
  return false
}

async function bootEngine(tag, file = outfile) {
  installTimers()
  audios = []
  pendingPlays = []
  fetchPending = []
  graphPending = []
  wiredSet = new Set()
  globalThis.__fetchPending = fetchPending
  globalThis.__graphPending = graphPending
  globalThis.__wired = wiredSet
  globalThis.__hqCb = null
  const engine = await import(pathToFileURL(file).href + `?case=${tag}`)
  engine.setVolume(0.8)
  return engine
}

async function playFirst(engine, song, wire) {
  engine.loadAndPlay(song, SONGS, true).catch((e) => console.log('  [debug] loadAndPlay 抛错:', e))
  await flush()
  const f = fetchPending.shift()
  f.resolve({ url: `guaq-media://local?path=${song.id}.mp3` })
  await flush()
  const g = graphPending.shift()
  if (wire) wiredSet.add(g.a)
  g.res()
  await flush()
}

console.log('\n专项用例：淡出释放边界')
{
  const e = await bootEngine('unwired')
  await playFirst(e, SONGS[0], false)
  const deck0 = audios[0]
  check('首曲在播', !!deck0 && !deck0.paused)
  e.loadAndPlay(SONGS[1], SONGS, true)
  await flush()
  check(
    '未接线元素切歌后立即静音（不做无效淡出）',
    deck0.paused === true && deck0._src === '',
    `paused=${deck0.paused} src=${deck0._src || '-'}`,
  )
}
{
  const e = await bootEngine('wired')
  await playFirst(e, SONGS[0], true)
  const deck0 = audios[0]
  check('接线元素首曲在播', !!deck0 && !deck0.paused)
  e.loadAndPlay(SONGS[1], SONGS, true)
  await flush()
  check('接线元素切歌后保留 200ms 淡出（不是硬切）', deck0.paused === false)
  advance(300)
  await flush()
  check('淡出结束后旧 deck 已停', deck0.paused === true)
  const live = playingNow()
  check('此刻最多一个 deck 出声', live.length <= 1, `${live.length} 个`)
}

// 网页端多首歌「按暂停也停不下来」的根因：HMR 换代后，上一代的 <audio> 已不在
// 任何模块闭包里，新实例的 decks 是空池子 —— 只有跨代登记能停掉它们。
// 这里模拟最坏情况（dispose 没走，直接求值下一代），断言上一代元素被硬停。
console.log('\n专项用例：HMR 换代清理（网页端多播根因）')
{
  const gen1 = await bootEngine('hmr-1', devOutfile)
  await playFirst(gen1, SONGS[0], false)
  const orphan = audios[0]
  check('第一代：元素在播', !!orphan && !orphan.paused)
  check('第一代：元素已登记到跨代池子', (globalThis.__guaqAudioPool?.size ?? 0) >= 1)

  // 第二代引擎实例启动（模拟 Vite 重新求值 engine.ts，且旧实例的 dispose 未执行）
  const gen2 = await bootEngine('hmr-2', devOutfile)
  check(
    '第二代启动时已硬停上一代仍在播放的元素',
    orphan.paused === true && orphan._src === '',
    `paused=${orphan.paused} src=${orphan._src || '-'}`,
  )
  // 第二代自己也要把池子登记好，否则下一次换代又会漏
  check('第二代已接管跨代登记', (globalThis.__guaqAudioPool?.size ?? 0) === 0)
  // 审计入口存在（用户自查用）
  check(
    'debug 入口可用（dump/stopAll）',
    typeof globalThis.__guaqAudioDebug?.dump === 'function' &&
      typeof globalThis.__guaqAudioDebug?.stopAll === 'function',
  )
  void gen2
}

// ── 高品质热切专项：主进程 audio:hq-ready → 同曲同进度切 deck ──
// 这里必须覆盖四条最容易回归的边界：正常切源、暂停态换源、身份不匹配拒绝、
// 临近结尾拒绝。它们不抛异常，错了只会「切错歌 / 自动播放 / 多一个 deck」。
console.log('\n专项用例：高品质热切')
{
  const e = await bootEngine('hq-live')
  await playFirst(e, SONGS[0], true)
  const oldDeck = audios[0]
  oldDeck.currentTime = 42
  check('热切前旧 deck 在播', !oldDeck.paused && oldDeck._src.includes('1000'))

  globalThis.__hqCb({
    id: String(SONGS[0].id),
    source: 'netease',
    quality: 'high',
    url: 'guaq-media://local?path=1000-hi320.mp3',
  })
  await flush()
  const graph = graphPending.shift()
  if (graph) {
    wiredSet.add(graph.a)
    graph.res()
  }
  await flush()
  advance(100)
  await flush()
  const nextDeck = audios[1]
  const playRec = pendingPlays.find((r) => r.audio === nextDeck)
  if (playRec) settlePlay(playRec)
  await flush()

  check('热切创建了第二个 deck', !!nextDeck, `audios=${audios.length}`)
  check(
    '旧 deck 已停且清空音源',
    oldDeck.paused === true && oldDeck._src === '',
    `paused=${oldDeck.paused} src=${oldDeck._src || '-'}`,
  )
  check(
    '新 deck 从旧 deck 同一进度继续播',
    !!nextDeck && nextDeck.paused === false && nextDeck.currentTime === 42,
    `paused=${nextDeck?.paused} time=${nextDeck?.currentTime}`,
  )
  check('热切后仍只有一个 deck 出声', playingNow().length === 1, `${playingNow().length} 个`)
  check('播放位置仍为 42s', e.getLiveTime() === 42, `live=${e.getLiveTime()}`)

  // 身份不匹配（同 id 不同平台 / 不同 id）必须拒绝，不得新建第三个 deck
  const before = audios.length
  globalThis.__hqCb({
    id: String(SONGS[1].id),
    source: 'netease',
    quality: 'high',
    url: 'guaq-media://local?path=1001-hi320.mp3',
  })
  await flush()
  check('身份不匹配不触发热切', audios.length === before, `audios=${audios.length}`)

  // 临近结尾：只剩 2 秒，热切没有意义，必须保持当前 deck
  nextDeck.currentTime = 178
  globalThis.__hqCb({
    id: String(SONGS[0].id),
    source: 'netease',
    quality: 'high',
    url: 'guaq-media://local?path=1000-hi320.mp3',
  })
  await flush()
  check(
    '剩余不足 5 秒不热切',
    audios.length === before && !nextDeck.paused,
    `audios=${audios.length}`,
  )
}
{
  const e = await bootEngine('hq-paused')
  await playFirst(e, SONGS[0], true)
  const oldDeck = audios[0]
  oldDeck.currentTime = 30
  e.pause()
  check('热切前用户已暂停', oldDeck.paused === true)

  globalThis.__hqCb({
    id: String(SONGS[0].id),
    source: 'netease',
    quality: 'lossless',
    url: 'guaq-media://local?path=1000-flac.mp3',
  })
  await flush()
  const graph = graphPending.shift()
  if (graph) {
    wiredSet.add(graph.a)
    graph.res()
  }
  await flush()
  const nextDeck = audios[1]
  check('暂停态换源后仍是暂停', !!nextDeck && nextDeck.paused === true)
  check('暂停态换源保留进度', nextDeck?.currentTime === 30, `time=${nextDeck?.currentTime}`)
  check('暂停态换源不调用 play()', nextDeck?.playCalls === 0, `playCalls=${nextDeck?.playCalls}`)
  check('暂停态旧 deck 已释放', oldDeck.paused === true && oldDeck._src === '')
}
{
  const e = await bootEngine('hq-stale')
  await playFirst(e, SONGS[0], true)
  e.loadAndPlay(SONGS[1], SONGS, true)
  await flush()
  const f = fetchPending.shift()
  f.resolve({ url: 'guaq-media://local?path=1001.mp3' })
  await flush()
  const graph = graphPending.shift()
  if (graph) {
    wiredSet.add(graph.a)
    graph.res()
  }
  await flush()
  const count = audios.length
  const srcBefore = audios[count - 1]._src
  globalThis.__hqCb({
    id: String(SONGS[0].id),
    source: 'netease',
    quality: 'high',
    url: 'guaq-media://local?path=1000-hi320.mp3',
  })
  await flush()
  check('切歌后迟到的旧热切被拒绝', audios.length === count, `audios=${audios.length}`)
  check('新歌 deck 未被旧事件改源', audios[count - 1]._src === srcBefore)
}
// ── 专项用例：删除在播曲的续播约定（v1.14.0 的 P1-1 / U1-2）──────────────
// 根因：数据层已按模式写好续播目标，引擎却在「删的是当前曲」时无条件停播复位，把约定掐断 ——
// 与确认弹窗「删除后会继续播完，再切到下一首」相反。
// 用真实 queueStore：删中间那首、队列未空 → 必须继续播；播完按续播目标接 S3，
// 而不是跳回队首 S0（幽灵态下 pickNext 的回退正是队首，这条正是要挡的）。
console.log('\n专项用例：删除在播曲的续播约定')
{
  const e = await bootEngine('remove-current-keep')
  e.setMode('order')
  await playFirst(e, SONGS[2], true)
  const deck0 = audios[0]
  deck0.currentTime = 42
  check('删除前：中间那首在播', !!deck0 && !deck0.paused)

  e.removeFromQueue(`netease:${SONGS[2].id}`)
  await flush()
  check(
    '删在播曲（队列未空）不停播、不清音源',
    !!deck0 && !deck0.paused && deck0._src !== '',
    `paused=${deck0?.paused} src=${deck0?._src || '-'}`,
  )
  check('播放位置没有被复位', e.getLiveTime() === 42, `live=${e.getLiveTime()}`)

  // 自然播完：必须按数据层写下的续播目标接上，而不是跳回队首
  deck0.paused = true
  deck0.dispatchEvent(new Event('ended'))
  await flush()
  advance(10)
  await flush()
  const wanted = String(SONGS[3].id)
  const head = String(SONGS[0].id)
  check(
    '播完按续播目标取源（不是队首）',
    fetchPending.some((r) => String(r.song.id) === wanted) &&
      !fetchPending.some((r) => String(r.song.id) === head),
    `取源中的歌：${fetchPending.map((r) => r.song.id).join(',')}`,
  )
}
{
  const e = await bootEngine('remove-current-emptied')
  e.setMode('order')
  e.loadAndPlay(SONGS[0], [SONGS[0]], true).catch(() => {})
  await flush()
  fetchPending.shift().resolve({ url: `guaq-media://local?path=${SONGS[0].id}.mp3` })
  await flush()
  graphPending.shift().res()
  await flush()
  const deck0 = audios[0]
  deck0.currentTime = 42
  check('单首队列：删除前在播', !!deck0 && !deck0.paused)

  e.removeFromQueue(`netease:${SONGS[0].id}`)
  await flush()
  check(
    '队列被清空时立即停播并清音源',
    deck0.paused === true && deck0._src === '',
    `paused=${deck0.paused} src=${deck0._src || '-'}`,
  )
  check('播放位置被复位', e.getLiveTime() === 0, `live=${e.getLiveTime()}`)
}
{
  // 顺序模式删掉队尾那首在播曲：队列未空但「没有下一首」，播完必须停，不能跳回队首
  const e = await bootEngine('remove-last-order')
  e.setMode('order')
  await playFirst(e, SONGS[5], true)
  const deck0 = audios[0]
  check('删除前：队尾那首在播', !!deck0 && !deck0.paused)

  e.removeFromQueue(`netease:${SONGS[5].id}`)
  await flush()
  check(
    '删队尾在播曲（队列未空）不停播',
    !!deck0 && !deck0.paused && deck0._src !== '',
    `paused=${deck0?.paused} src=${deck0?._src || '-'}`,
  )

  deck0.paused = true
  deck0.dispatchEvent(new Event('ended'))
  await flush()
  advance(10)
  await flush()
  check(
    '顺序模式删队尾：播完即停，不再取源',
    fetchPending.length === 0,
    `取源中的歌：${fetchPending.map((r) => r.song.id).join(',')}`,
  )
}

// ── 专项用例：建图等待期间切歌（await 后漏校验竞态）──────────────────
// 取源与歌词之后还有一次 `await ensureAudioGraph(a)`：它回来时用户可能已点了别的歌。
// 不校验就会拿早已作废的 deck 起播，并经 silenceOtherDecks 把正在响的新歌掐掉 ——
// 表现是「点了新歌，响起来的却是旧歌」。
console.log('\n专项用例：建图等待期间切歌')
{
  const e = await bootEngine('stale-graph')
  e.setMode('order')
  // 第一首：取源完成，卡在「建图」上不结算
  e.loadAndPlay(SONGS[0], SONGS, true).catch(() => {})
  await flush()
  fetchPending.shift().resolve({ url: `guaq-media://local?path=${SONGS[0].id}.mp3` })
  await flush()
  const ga = graphPending.shift()
  check('第一首卡在建图等待', !!ga && graphPending.length === 0)

  // 第二首：完整走完并起播
  e.loadAndPlay(SONGS[1], SONGS, true).catch(() => {})
  await flush()
  fetchPending.shift().resolve({ url: `guaq-media://local?path=${SONGS[1].id}.mp3` })
  await flush()
  const gb = graphPending.shift()
  gb.res()
  await flush()
  const recB = pendingPlays.find((r) => r.audio === gb.a)
  if (recB) settlePlay(recB)
  await flush()
  advance(300)
  await flush()
  check('第二首已起播且只有一个 deck 出声', playingNow().length === 1, `${playingNow().length} 个`)

  // 这时才放行第一首的建图：它必须发现自己已被取代，不得起播、更不得掐掉新歌
  ga.res()
  await flush()
  advance(300)
  await flush()
  const live = playingNow()
  check(
    '迟到的第一首没有起播，也没有掐掉第二首',
    live.length === 1 && live[0] === gb.a,
    `live=${live.length} src=${live.map((a) => a._src).join(',')}`,
  )
  check('没有因此新建 deck', audios.length === 2, `audios=${audios.length}`)
}

// ── 专项用例：取源中清空队列，状态条不得永久停在「取源中」──────────────
// 在途那一轮回来后会在 seq 校验处直接 return，于是没人复位 loadingUrlId：
// 状态条永久「取源中」，点播放只会得到「音源仍在加载」。
console.log('\n专项用例：取源中清空队列的状态复位')
{
  const e = await bootEngine('loading-cleared')
  e.loadAndPlay(SONGS[0], SONGS, true).catch(() => {})
  await flush()
  check(
    '取源中：loadingUrlId 指向该曲',
    String(e.playerState.loadingUrlId) === String(SONGS[0].id),
    String(e.playerState.loadingUrlId),
  )
  e.clearQueue()
  await flush()
  check(
    '清空队列后 loadingUrlId 复位',
    e.playerState.loadingUrlId === null,
    String(e.playerState.loadingUrlId),
  )
  // 在途的旧取源回来后不得复活（幽灵复活）
  const f = fetchPending.shift()
  if (f) f.resolve({ url: `guaq-media://local?path=${SONGS[0].id}.mp3` })
  await flush()
  advance(50)
  await flush()
  check(
    '在途取源回来后不复活',
    e.playerState.currentSong === null && playingNow().length === 0 && audios.length === 0,
    `currentSong=${e.playerState.currentSong?.name} live=${playingNow().length} audios=${audios.length}`,
  )
}

// ── 专项用例：全部无源时的文案必须区分「断网」与「确实没音源」──────────
// 断网时每一首都取不到源，旧文案一律报「队列里的歌都找不到音源，换几首试试」——
// 把人引向换歌，而用户真正该做的是查网络。
console.log('\n专项用例：无源文案区分断网与缺源')
// 取源失败后还有救援链（missing / preview-only 才会走）与多层 await，
// 一次 flush 不够让 loadAndPlay 走到「全部试过」分支；多放行几轮再断言。
const settle = async () => {
  await flush(30)
  advance(50)
  await flush(30)
}
{
  const e = await bootEngine('all-fail-network')
  e.loadAndPlay(SONGS[0], [SONGS[0]], true).catch(() => {})
  await flush()
  fetchPending.shift().resolve({ url: null, reason: 'network' })
  await settle()
  check(
    '断网时不再报「都找不到音源」',
    e.playerState.error !== '队列里的歌都找不到音源，换几首试试',
    e.playerState.error,
  )
  // 现行文案为「队列里的歌都播不了：网络异常，检查连接」（带队列前缀 + 具体原因），
  // 断言收敛为「必须带网络提示」而不是逐字相等，避免文案微调就误报。
  check(
    '断网时给网络提示',
    (e.playerState.error || '').includes('网络异常，检查连接'),
    e.playerState.error,
  )
}
{
  const e = await bootEngine('all-fail-missing')
  e.loadAndPlay(SONGS[0], [SONGS[0]], true).catch(() => {})
  await flush()
  fetchPending.shift().resolve({ url: null, reason: 'missing' })
  await settle()
  check(
    '确实无源时保留原文案',
    e.playerState.error === '队列里的歌都找不到音源，换几首试试',
    e.playerState.error,
  )
}

if (caseFailed === 0) console.log('  全部通过')

for (let seed = 1; seed <= ROUNDS; seed++) {
  const ok = await runSeed(seed)
  if (!ok) {
    failed++
    if (failed >= 3) break
  }
}
globalThis.setTimeout = realSetTimeout
if (failed === 0 && caseFailed === 0)
  console.log(`\n✓ ${ROUNDS} 轮随机时序 + 专项用例，未出现并发播放`)
else console.log(`\n✗ 随机时序失败 ${failed} 例 / 专项用例失败 ${caseFailed} 例`)
process.exit(failed === 0 && caseFailed === 0 ? 0 : 1)
