import { useSyncExternalStore } from 'react'
import { stopTrack, trackPlay } from '../lib/playStats'

/** 音源平台。netease 为主源；tencent/kugou 做曲库补充 */
export type MusicSource = 'netease' | 'tencent' | 'kugou'

export const SOURCE_LABEL: Record<MusicSource, string> = {
  netease: '网易云',
  tencent: 'QQ音乐',
  kugou: '酷狗',
}

export const SOURCE_LIST: MusicSource[] = ['netease', 'tencent', 'kugou']

export interface Song {
  /** 平台 id。netease 为纯数字；tencent 为 mid、kugou 为 hash（字母数字串） */
  id: number | string
  name: string
  artists: string
  /** 秒 */
  duration?: number
  cover?: string
  /** 该歌曲来自哪个平台，缺省视为网易云 */
  source?: MusicSource
}

/** 平台的 id 会冲突（不同厂同 id 是不同歌），用「平台:id」作为去重/身份主键 */
export function keyOf(song: Pick<Song, 'id' | 'source'>): string {
  return `${song.source ?? 'netease'}:${song.id}`
}
export function sameSong(
  a?: Pick<Song, 'id' | 'source'> | null,
  b?: Pick<Song, 'id' | 'source'> | null,
): boolean {
  return !!a && !!b && keyOf(a) === keyOf(b)
}

export interface LyricLine {
  time: number
  text: string
}

export type PlayMode = 'order' | 'shuffle' | 'loop'

/** 自建歌单。收藏列表(favorites)即默认歌单「我的收藏」，不在此列 */
export interface Playlist {
  id: string
  name: string
  songs: Song[]
}

const LS_QUEUE = 'guaq.queue'
const LS_VOLUME = 'guaq.volume'
const LS_FAVORITES = 'guaq.favorites'
const LS_PLAYLISTS = 'guaq.playlists'

// 音乐 API 访问令牌（与服务端一致，url/lrc 接口校验用）
const MUSIC_TOKEN = 'guaq-player-2026'

function loadList(key: string): Song[] {
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return []
    const list = JSON.parse(raw) as Song[]
    return Array.isArray(list) ? list : []
  } catch {
    return []
  }
}

function loadQueue(): Song[] {
  return loadList(LS_QUEUE)
}

function loadFavorites(): Song[] {
  return loadList(LS_FAVORITES)
}

function loadPlaylists(): Playlist[] {
  try {
    const raw = localStorage.getItem(LS_PLAYLISTS)
    if (!raw) return []
    const list = JSON.parse(raw) as Playlist[]
    if (!Array.isArray(list)) return []
    return list.filter(
      (p) => p && typeof p.id === 'string' && typeof p.name === 'string' && Array.isArray(p.songs),
    )
  } catch {
    return []
  }
}

function loadVolume(): number {
  try {
    const v = Number(localStorage.getItem(LS_VOLUME))
    return Number.isFinite(v) && v >= 0 && v <= 1 ? v : 0.8
  } catch {
    return 0.8
  }
}

export function formatTime(sec: number | undefined): string {
  if (!sec || isNaN(sec)) return '0:00'
  const m = Math.floor(sec / 60)
  const s = Math.floor(sec % 60)
  return `${m}:${s.toString().padStart(2, '0')}`
}

// 网络请求统一超时：上游/主进程任一环节挂起时不能无限等，否则「取源中…」永久转圈。
// 超时按各调用方既有错误路径收敛（搜索→失败提示、取源→network、歌词→空、榜单→error）
const REQUEST_TIMEOUT_MS = 20_000

function withTimeout<T>(p: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('request timeout')), REQUEST_TIMEOUT_MS)
    p.then(
      (v) => {
        clearTimeout(t)
        resolve(v)
      },
      (e) => {
        clearTimeout(t)
        reject(e)
      },
    )
  })
}

// 音乐 API 统一入口，双通道返回结构一致：
// - 桌面端：走 preload 暴露的 IPC，由主进程直接 import handleMusicRequest。
//   dev（连 vite）与打包（loadFile 静态）走同一条代码路径，不会出现「开发能播、
//   打包 404」——因为它压根不依赖 vite 中间件。
// - Web 预览：无主进程时退回同源 /api/music（仅 vite dev 中间件提供）。
// 两条通道最终都由 server/music.ts 的 handleMusicRequest 出结果，参数完全相同。
async function musicJson<T>(params: Record<string, string>): Promise<T> {
  const guaq = typeof window !== 'undefined' ? window.guaq : undefined
  if (guaq?.isDesktop) {
    const payload = await withTimeout(guaq.music(params))
    // 主进程把响应体降成逐字节数组跨进程传递（音频级大对象才致命，JSON 很小），
    // 这里还原成字符串再解析。
    return JSON.parse(new TextDecoder().decode(new Uint8Array(payload.body))) as T
  }
  const qs = new URLSearchParams(params)
  const res = await withTimeout(fetch(`/api/music?${qs.toString()}`))
  return (await res.json()) as T
}

function parseLyric(lrc: string): LyricLine[] {
  const lines: LyricLine[] = []
  const tag = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g
  for (const raw of lrc.split('\n')) {
    const times: number[] = []
    tag.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = tag.exec(raw))) {
      const frac = (m[3] ?? '0').padEnd(3, '0').slice(0, 3)
      times.push(Number(m[1]) * 60 + Number(m[2]) + Number(frac) / 1000)
    }
    const text = raw.replace(/\[[^\]]*\]/g, '').trim()
    if (!text || times.length === 0) continue
    for (const t of times) lines.push({ time: t, text })
  }
  return lines.sort((a, b) => a.time - b.time)
}

async function searchSongs(keyword: string, source: MusicSource = 'netease'): Promise<Song[]> {
  // 失败向上抛异常（网络异常/上游错误），由调用方区分「搜索失败」与「无结果」；
  // 上游返回错误/错误（非数组）同样视为失败，不能静默当作空结果。
  const json = await musicJson<
    Array<{
      id: number | string
      name?: string
      artist?: string[]
      duration?: number
      cover?: string
    }>
  >({ server: source, type: 'search', id: keyword, limit: '50' })
  if (!Array.isArray(json)) throw new Error('search upstream error')
  return json.map((s) => ({
    id: s.id,
    name: s.name || '',
    artists: (s.artist ?? []).join(', '),
    duration: s.duration && s.duration > 0 ? s.duration : undefined,
    cover: s.cover || undefined,
    source,
  }))
}

export interface Toplist {
  id: number
  name: string
  desc?: string
}

/** 排行榜目录（内置，不走上游） */
async function fetchToplists(): Promise<Toplist[]> {
  const json = await musicJson<Toplist[]>({ server: 'netease', type: 'toplist' })
  return Array.isArray(json) ? json : []
}

/** 读取某个排行榜（榜即官方歌单）的完整歌曲列表 */
async function fetchToplistSongs(id: number): Promise<Song[]> {
  const json = await musicJson<
    Array<{
      id: number
      name?: string
      artist?: string[]
      duration?: number
      cover?: string
    }>
  >({ server: 'netease', type: 'playlist', id: String(id) })
  if (!Array.isArray(json)) throw new Error('toplist upstream error')
  return json.map((s) => ({
    id: s.id,
    name: s.name || '',
    artists: (s.artist ?? []).join(', '),
    duration: s.duration && s.duration > 0 ? s.duration : undefined,
    cover: s.cover || undefined,
    source: 'netease',
  }))
}
type UrlFailureReason = 'preview-only' | 'network' | 'upstream' | 'missing'

interface UrlResult {
  /** 可直接喂给 <audio> 的地址；失败时为 null */
  url: string | null
  reason?: UrlFailureReason
}

const FAILURE_TEXT: Record<UrlFailureReason, string> = {
  'preview-only': '这首只有试听片段，没有完整版',
  network: '网络异常，检查连接',
  upstream: '音源接口异常，稍后再试',
  missing: '这首歌暂时没有免费音源',
}

/**
 * 取源并拿到可直接播放的地址。
 *
 * 桌面端：取源 → 完整性体检 → 下载落地全部在主进程完成，渲染层只拿到本地缓存
 * 文件的协议地址。既避免直链约 1 小时后失效，也让几十兆音频不必跨进程传输。
 *
 * Web 预览：无主进程时退回同源 /api/music 直链，仅 vite dev 中间件提供。
 */
async function fetchSongUrl(song: Song): Promise<UrlResult> {
  const guaq = typeof window !== 'undefined' ? window.guaq : undefined

  if (guaq?.isDesktop) {
    try {
      const r = await guaq.resolveAudio({
        id: song.id,
        name: song.name,
        artist: song.artists,
        duration: song.duration ?? 0,
        source: song.source ?? 'netease',
      })
      console.debug(
        `[dbg] resolveAudio 返回 ok=${r.ok} reason=${r.reason ?? 'n/a'} path=${r.path ?? '(无)'}`,
      )
      if (r.ok && r.path) return { url: guaq.audioUrl(r.path) }
      return { url: null, reason: r.reason ?? 'upstream' }
    } catch {
      return { url: null, reason: 'upstream' }
    }
  }

  try {
    const json = await musicJson<{ url?: string; reason?: string }>({
      server: song.source ?? 'netease',
      type: 'url',
      id: String(song.id),
      // 携带歌名/歌手，供服务端在网易云取不到源时跨平台重搜（提升可播覆盖率）
      name: song.name,
      artist: song.artists,
      // 携带 duration 供服务端做完整性体检（判断直链是完整歌曲还是十几秒试听片段）
      duration: String(song.duration || 0),
      token: MUSIC_TOKEN,
    })
    if (json.url) return { url: String(json.url) }
    // 403 + reason=preview-only 表示上游只给得出试听片段（版权受限）
    return { url: null, reason: json.reason === 'preview-only' ? 'preview-only' : 'missing' }
  } catch {
    return { url: null, reason: 'network' }
  }
}

async function fetchLyrics(
  id: number | string,
  source: MusicSource = 'netease',
): Promise<LyricLine[]> {
  try {
    const json = await musicJson<{ lyric?: string }>({
      server: source,
      type: 'lrc',
      id: String(id),
      token: MUSIC_TOKEN,
    })
    return parseLyric(json.lyric ?? '')
  } catch {
    return []
  }
}

// ── 全局共享播放器状态（模块级单例） ──
let currentSong: Song | null = null
let playing = false
let loadingUrlId: number | string | null = null
let currentTime = 0
let duration = 0
let volume = loadVolume()
let lyrics: LyricLine[] = []
let error = ''
let mode: PlayMode = 'order'

let audio: HTMLAudioElement | null = null
let queue: Song[] = loadQueue()
let favorites: Song[] = loadFavorites()
let playlists: Playlist[] = loadPlaylists()
let shuffleOrder: number[] = []
let analyser: AnalyserNode | null = null
let audioCtx: AudioContext | null = null
let freqData: Uint8Array | null = null
// 频谱基准（慢速跟随响度，用于对比拉伸）
let _spectrumRef = 1

// 自动切歌延迟：无源/加载失败时统一延迟再跳，避免「有源却立即报错」时无停顿连跳。
const AUTO_FALLBACK_DELAY_MS = 2600
let autoDelayTimer: ReturnType<typeof setTimeout> | null = null

function clearAutoDelay() {
  if (autoDelayTimer) {
    clearTimeout(autoDelayTimer)
    autoDelayTimer = null
  }
}

function scheduleAutoPlay(song: Song) {
  clearAutoDelay()
  autoDelayTimer = setTimeout(() => {
    autoDelayTimer = null
    loadAndPlay(song)
  }, AUTO_FALLBACK_DELAY_MS)
}

// 删除当前播放曲后、待其播完才续播的目标。
// pendingNext：顺序/循环模式下固定指向删除前队列里的下一首；
// pendingRandom：随机模式下待播完成后，从保留队列里再重新随机一首。
let pendingNext: Song | null = null
let pendingRandom = false

interface Snapshot {
  currentSong: Song | null
  playing: boolean
  loadingUrlId: number | string | null
  currentTime: number
  duration: number
  volume: number
  lyrics: LyricLine[]
  error: string
  queue: Song[]
  mode: PlayMode
  favorites: Song[]
  playlists: Playlist[]
}

let snapshot: Snapshot = {
  currentSong,
  playing,
  loadingUrlId,
  currentTime,
  duration,
  volume,
  lyrics,
  error,
  queue,
  mode,
  favorites,
  playlists,
}

const listeners = new Set<() => void>()

function makeSnapshot(): Snapshot {
  return {
    currentSong,
    playing,
    loadingUrlId,
    currentTime,
    duration,
    volume,
    lyrics,
    error,
    queue,
    mode,
    favorites,
    playlists,
  }
}

function emit() {
  snapshot = makeSnapshot()
  listeners.forEach((l) => l())
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function getSnapshot(): Snapshot {
  return snapshot
}

function persistQueue() {
  try {
    localStorage.setItem(LS_QUEUE, JSON.stringify(queue))
  } catch {
    /* 隐私模式等场景忽略 */
  }
}

function persistVolume() {
  try {
    localStorage.setItem(LS_VOLUME, String(volume))
  } catch {
    /* ignore */
  }
}

function persistFavorites() {
  try {
    localStorage.setItem(LS_FAVORITES, JSON.stringify(favorites))
  } catch {
    /* 隐私模式等场景忽略 */
  }
}

function persistPlaylists() {
  try {
    localStorage.setItem(LS_PLAYLISTS, JSON.stringify(playlists))
  } catch {
    /* 隐私模式等场景忽略 */
  }
}

// ── 随机（洗牌）播放 ──
// 生成一次全列表洗牌（Fisher-Yates），随机模式下按 shuffleOrder 顺序播放，
// 播完一轮重新洗牌，保证一轮内不重复、不跳过任何一首。
function buildShuffleOrder() {
  shuffleOrder = queue.map((_, i) => i)
  for (let i = shuffleOrder.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[shuffleOrder[i], shuffleOrder[j]] = [shuffleOrder[j], shuffleOrder[i]]
  }
}

// 手动播放某首歌后调用：以该歌为序列起点，其余歌曲随机排在其后，
// 这样点「下一曲」会从其余歌曲里随机开始，且本轮内不重复当前歌。
function resetShuffleForManual() {
  if (mode !== 'shuffle') return
  if (queue.length <= 1) {
    shuffleOrder = [0]
    return
  }
  const curIdx = queue.findIndex((s) => sameSong(s, currentSong))
  const rest = queue.map((_, i) => i).filter((i) => i !== curIdx)
  for (let i = rest.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[rest[i], rest[j]] = [rest[j], rest[i]]
  }
  shuffleOrder = curIdx === -1 ? rest : [curIdx, ...rest]
}

// 随机模式下取「下一首」在队列中的索引（必要时自动重建序列）
function shufflePickIndex(): number {
  if (queue.length <= 1) return 0
  if (shuffleOrder.length !== queue.length) buildShuffleOrder()
  const curIdx = queue.findIndex((s) => sameSong(s, currentSong))
  const pos = curIdx === -1 ? -1 : shuffleOrder.indexOf(curIdx)
  if (pos !== -1 && pos < shuffleOrder.length - 1) return shuffleOrder[pos + 1]
  buildShuffleOrder()
  if (shuffleOrder[0] !== curIdx) return shuffleOrder[0]
  if (shuffleOrder.length > 1) {
    ;[shuffleOrder[0], shuffleOrder[1]] = [shuffleOrder[1], shuffleOrder[0]]
    return shuffleOrder[0]
  }
  return shuffleOrder[0]
}

// 自动跳过计数器：防止「全部歌曲无音源」时无限递归跳过
let autoSkipCount = 0

// 取源竞态守卫：loadAndPlay 等取源期间用户又点了别的歌时，过期的取源结果
// 不得再创建 Audio 播放（否则两首歌同时出声/错乱跳歌），用自增序号判新旧
let loadSeq = 0

/**
 * 播放整个列表（榜单 / 歌单「播放全部」）。
 * 保留当前播放模式（顺序 / 单曲循环 / 随机），从列表第一首开始播。
 * 列表为空时不做任何事。
 */
function playList(list: Song[]) {
  if (list.length === 0) return
  loadAndPlay(list[0], list, true)
}

async function loadAndPlay(song: Song, list?: Song[], manual = false) {
  clearAutoDelay()
  if (manual) autoSkipCount = 0
  const seq = ++loadSeq
  // 任何新的主动播放都作废此前「删除当前曲后待播」的续播目标
  pendingNext = null
  pendingRandom = false

  if (audio) {
    audio.pause()
    audio.src = ''
    audio = null
  }
  if (list && list.length > 0) {
    queue = [...list]
    persistQueue()
  } else {
    // 未显式重置队列时，把当前要播的歌补进队列（去重）。
    // 这样「立即播放」的歌会出现在队列里，且自动切歌/切歌后播放过的歌都保留在列，
    // 不会因切歌而从列表消失。
    if (!queue.some((q) => sameSong(q, song))) {
      queue = [...queue, song]
      persistQueue()
    }
  }
  loadingUrlId = song.id
  // 切歌前先结算当前活跃聆听段的收听时长统计，再切到新歌
  stopTrack()
  currentSong = song
  playing = false
  currentTime = 0
  duration = song.duration ?? 0
  lyrics = []
  error = ''
  emit()

  if (manual) resetShuffleForManual()

  const [urlResult, lyricsResult] = await Promise.all([
    fetchSongUrl(song),
    fetchLyrics(song.id, song.source ?? 'netease'),
  ])
  // 取源期间用户已点了别的歌：本次结果整体作废，不再创建 Audio（防双音频/跳歌）
  if (seq !== loadSeq) return
  loadingUrlId = null
  lyrics = lyricsResult
  emit()

  if (!urlResult.url) {
    autoSkipCount++
    if (autoSkipCount > queue.length) {
      error = '队列里的歌都找不到音源，换几首试试'
      autoSkipCount = 0
      emit()
      return
    }
    const target = pickNext()
    if (target && !sameSong(target, song)) scheduleAutoPlay(target)
    else {
      // 有下一首就继续自动切，只在无处可去时把具体原因摆给用户
      error = FAILURE_TEXT[urlResult.reason ?? 'missing']
      emit()
    }
    return
  }
  autoSkipCount = 0

  const a = new Audio(urlResult.url)
  a.volume = volume
  audio = a
  console.debug(`[dbg] 创建 audio src=${urlResult.url} volume=${a.volume} muted=${a.muted}`)

  // 接入 AnalyserNode 驱动真实频谱律动（createMediaElementSource 会把音频
  // 路由进图里，必须在首次 play 前接一次；重复调用会抛错，故用 guard）
  await attachAnalyser(a)

  // 音源加载失败（403 / VIP 限制 / CDN 掉线 / 音频损坏）时自动切下一首
  a.addEventListener('error', (e) => {
    console.warn('[dbg] audio error 事件(加载失败):', e)
    if (audio !== a) return
    // 与 ended 一致先兑现「删除当前曲后续播」的约定：
    // 否则当前曲已从队列删除（幽灵态）时 pickNext 会因找不到它而跳回队首
    const postponed = pendingNext
    pendingNext = null
    // 音频出错：自动跳到下一首（不从头重播当前曲）
    const target = postponed && queue.some((q) => sameSong(q, postponed)) ? postponed : pickNext()
    if (target && !sameSong(target, song)) scheduleAutoPlay(target)
    else {
      error = '音频加载失败，重试或换个歌'
      playing = false
      emit()
    }
  })

  a.play()
    .then(() => {
      playing = true
      error = ''
      trackPlay({ key: keyOf(song), name: song.name, artist: song.artists ?? '' })
      console.debug(
        `[dbg] play() 成功 currentTime=${a.currentTime} paused=${a.paused} state=${audioCtx?.state}`,
      )
      emit()
    })
    .catch((err) => {
      // 自动播放被浏览器拦截等场景：保持暂停态，用户可再次点击播放重试
      playing = false
      console.warn('[dbg] play() 被拒/失败:', err?.name, err?.message)
      emit()
    })

  // 节流 timeupdate：原生每秒触发 4~60 次不等，节流到 250ms 一次，
  // 减少不必要的 re-render，同时保持进度条手感流畅。
  let lastEmit = 0
  a.addEventListener('timeupdate', () => {
    currentTime = a.currentTime
    const now = performance.now()
    if (now - lastEmit >= 250) {
      lastEmit = now
      emit()
    }
  })
  a.addEventListener('ended', () => {
    const postponed = pendingNext
    pendingNext = null
    const randomize = pendingRandom
    pendingRandom = false
    // 做了一个删除当前曲的续播约定：即使单曲循环也播完续播，不卡在已删曲上
    if (!postponed && !randomize && mode === 'loop' && audio) {
      // 单曲循环重播：本次从头重新播放算又一次播放，计入统计（force 重计次）
      audio.currentTime = 0
      audio.play().catch(() => {})
      if (currentSong)
        trackPlay(
          { key: keyOf(currentSong), name: currentSong.name, artist: currentSong.artists ?? '' },
          true,
        )
      return
    }
    // 随机模式下从保留队列重新随机一首，且不选刚删的当前曲
    let target: Song | null = postponed
    if (!target && randomize && queue.length > 0) {
      buildShuffleOrder()
      target = queue[shuffleOrder[0]] ?? null
      if (target && sameSong(target, currentSong)) {
        target = queue[shuffleOrder[1]] ?? queue[0] ?? null
      }
    }
    if (!target && !randomize) target = pickNext()
    if (target) scheduleAutoPlay(target)
    else {
      playing = false
      currentTime = 0
      emit()
    }
  })
  a.addEventListener('loadedmetadata', () => {
    duration = a.duration || song.duration || 0
    console.debug(
      `[dbg] loadedmetadata duration=${a.duration} fragments=${a.seekable?.length ?? 0} readyState=${a.readyState}`,
    )
    emit()
  })
  a.addEventListener('playing', () => {
    console.debug(`[dbg] playing 事件触发（真正出声）time=${a.currentTime}`)
  })
}

// 已接入过 Analyser 的 audio 元素（createMediaElementSource 重复调用会抛错）
const analysed = new WeakSet<HTMLAudioElement>()

/**
 * 把 <audio> 接入 Web Audio 频谱图。
 *
 * 注意 createMediaElementSource 会抢占该元素的默认输出：一旦接入，声音只能经由
 * 音频图送达扬声器。因此必须确保 (1) AudioContext 已处于 running，(2) 分析节点一路
 * 连接到 destination。否则会出现「播放着却没声音、频谱条也不动」——这正是本函数
 * 要防住的故障。做法：先 await resume 到 running，再一次性完整建图，出错兜底为
 * 不接入（元素保持天然播放，声音正常，只是没有频谱）。
 */
async function attachAnalyser(a: HTMLAudioElement): Promise<void> {
  if (analysed.has(a)) return
  try {
    const Ctor =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
    audioCtx = audioCtx || new Ctor()
    // 等上下文真正进入 running 再建图，否则下游全静音（声+频谱一起丢）
    if (audioCtx.state === 'suspended') {
      try {
        await audioCtx.resume()
      } catch {
        /* 个别环境 resume 失败，下面的状态检查兜底 */
      }
    }
    console.debug(`[dbg] audioCtx state=${audioCtx.state}`)
    if (audioCtx.state !== 'running') {
      // 实在无权 resume：不接入，元素保持原生输出，保证有声音
      console.warn('[dbg] AudioContext 未 running，放弃接入频谱，保持原生输出')
      return
    }
    const src = audioCtx.createMediaElementSource(a)
    const an = audioCtx.createAnalyser()
    an.fftSize = 128
    an.smoothingTimeConstant = 0.82
    // 默认 maxDecibels=-30 会让现代母带的低频恒饱和在 230~255，歌曲间无差异；
    // 抬高到 -12dB 恢复动态空间，节拍起伏才能体现在字节数据上
    an.minDecibels = -85
    an.maxDecibels = -12
    src.connect(an)
    an.connect(audioCtx.destination)
    analyser = an
    freqData = new Uint8Array(an.frequencyBinCount)
    analysed.add(a)
    console.debug('[dbg] 频谱接入成功 analyser+destination 已连')
  } catch (err) {
    console.warn('[dbg] 频谱接线异常（已尝试保住声音）:', err)
    // 音频图不可用时不该静音：此时若已在 createMediaElementSource 之后抛错，
    // 元素已被重新路由进图里，这里尽量把它接回 destination 保住声音
    if (audioCtx && analyser) {
      try {
        analyser.connect(audioCtx.destination)
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * 读取当前频谱能量（0~1）。播放中返回真实音频数据，暂停或频谱不可用时返回 0。
 * 已改为按当前帧的峰值做动态归一化，能量会随音乐起伏而不是固定饱和。
 * 由律动可视化组件在 rAF 里轮询，避免走 React 状态造成每帧 re-render。
 */
export function readEnergy(): number {
  if (!analyser || !freqData || !playing) return 0
  try {
    analyser.getByteFrequencyData(freqData as Uint8Array<ArrayBuffer>)
  } catch (e) {
    console.warn('[dbg] getByteFrequencyData 异常，频谱恒 0:', e)
    return 0
  }
  // 覆盖前三档频段（中低频为主），对当前帧各 bin 取平均并动态归一
  const n = Math.min(32, freqData.length)
  let sum = 0
  let max = 0
  for (let i = 0; i < n; i++) {
    const v = freqData[i]
    sum += v
    if (v > max) max = v
  }
  const e = sum / n // 当前帧平均幅度（0~255）
  // 与 readSpectrumBars 共用 AGC 基准做归一：maxDecibels 抬高后字节整体变小，
  // 除以固定 255 会让背景律动塌陷，改随响度基准起伏
  return Math.min(1, e / Math.max(90, _spectrumRef))
}

/**
 * 读取连续簇的频谱能量（每条柱一个值，0..1）。频谱不可用/未播放时返回全低于阈值，由调用方回落。
 * 逐柱真实频段驱动：把 analyser 的 64 个 bin 映射到 count 个柱，每柱取对应频段的均值并做动态归一，
 * 使每根条跟随对应频率区的真实能量变化。
 */
export function readSpectrumBars(count: number): number[] {
  const out = new Array<number>(count).fill(0)
  if (!analyser || !freqData || !playing || count <= 0) return out
  try {
    analyser.getByteFrequencyData(freqData as Uint8Array<ArrayBuffer>)
  } catch {
    return out
  }
  const binCount = freqData.length // fftSize=128 → 64
  if (binCount < 2) return out
  // 对数分布：低频段占更多柱子，视觉上更贴近人耳分布
  let framePeak = 1
  for (let b = 0; b < count; b++) {
    const lo = Math.floor(Math.pow(b / count, 1.7) * binCount)
    const hi = Math.max(lo + 1, Math.floor(Math.pow((b + 1) / count, 1.7) * binCount))
    const end = Math.min(hi, binCount)
    let s = 0
    for (let i = Math.min(lo, binCount - 1); i < end; i++) s += freqData[i]
    const avg = s / Math.max(1, end - Math.min(lo, binCount - 1))
    out[b] = avg
    if (avg > framePeak) framePeak = avg
  }
  // 全局 AGC：快攻慢放。峰值保留各柱相对比例（不抹平差异），
  // 响段整体抬高、间奏缓慢回落；下限 50 避免静音段放大噪声
  if (framePeak > _spectrumRef) _spectrumRef = framePeak
  else _spectrumRef = Math.max(50, _spectrumRef + (framePeak - _spectrumRef) * 0.04)
  // 线性归一到峰值，保留真实对比（不再开方抬高中间值）
  for (let b = 0; b < count; b++) {
    out[b] = Math.min(1, Math.max(0, out[b] / _spectrumRef))
  }
  return out
}

function pickNext(): Song | null {
  if (!currentSong || queue.length === 0) return null
  if (mode === 'shuffle') return queue[shufflePickIndex()]
  const idx = queue.findIndex((s) => sameSong(s, currentSong))
  if (idx === -1) return queue[0]
  return queue[(idx + 1) % queue.length]
}

function play() {
  if (!audio) return
  audio
    .play()
    .then(() => {
      playing = true
      if (currentSong)
        trackPlay({
          key: keyOf(currentSong),
          name: currentSong.name,
          artist: currentSong.artists ?? '',
        })
      emit()
    })
    .catch(() => {})
}

function pause() {
  if (!audio) return
  audio.pause()
  playing = false
  stopTrack()
  emit()
}

function toggle() {
  if (playing) pause()
  else play()
}

function next() {
  if (!currentSong || queue.length === 0) return
  let target: Song
  if (mode === 'shuffle') {
    target = queue[shufflePickIndex()]
  } else {
    const idx = queue.findIndex((s) => sameSong(s, currentSong))
    target = idx === -1 ? queue[0] : queue[(idx + 1) % queue.length]
  }
  loadAndPlay(target)
}

function prev() {
  if (!currentSong || queue.length === 0) return
  let target: Song
  if (mode === 'shuffle') {
    if (queue.length <= 1) {
      target = queue[0]
    } else {
      if (shuffleOrder.length !== queue.length) buildShuffleOrder()
      const curIdx = queue.findIndex((s) => sameSong(s, currentSong))
      const pos = curIdx === -1 ? -1 : shuffleOrder.indexOf(curIdx)
      if (pos === -1) {
        target = queue[shufflePickIndex()]
      } else {
        target = queue[shuffleOrder[(pos - 1 + shuffleOrder.length) % shuffleOrder.length]]
      }
    }
  } else {
    const idx = queue.findIndex((s) => sameSong(s, currentSong))
    target = idx === -1 ? queue[0] : queue[(idx - 1 + queue.length) % queue.length]
  }
  loadAndPlay(target)
}

function setVolume(v: number) {
  volume = v
  if (audio) audio.volume = v
  persistVolume()
  emit()
}

function seek(t: number) {
  if (audio) audio.currentTime = t
  currentTime = t
  emit()
}

function setMode(m: PlayMode) {
  mode = m
  if (m === 'shuffle') resetShuffleForManual()
  emit()
}

function cycleMode() {
  const order: PlayMode[] = ['order', 'shuffle', 'loop']
  mode = order[(order.indexOf(mode) + 1) % order.length]
  if (mode === 'shuffle') resetShuffleForManual()
  emit()
}

function stopAudio() {
  if (audio) {
    audio.pause()
    audio.src = ''
    audio = null
  }
  analyser = null
  freqData = null
}

/** 清空队列并停止播放 */
function clearQueue() {
  clearAutoDelay()
  stopAudio()
  pendingNext = null
  pendingRandom = false
  queue = []
  currentSong = null
  playing = false
  currentTime = 0
  duration = 0
  lyrics = []
  error = ''
  autoSkipCount = 0
  persistQueue()
  emit()
}

/** 加入队列；若当前无播放歌曲则自动开播 */
function addToQueue(song: Song) {
  if (queue.some((s) => sameSong(s, song))) return
  queue = [...queue, song]
  persistQueue()
  emit()
  if (!currentSong) loadAndPlay(song, undefined, true)
}

// 删除歌曲后修正续播目标：若待播目标恰好被删，顺延到它在删除前队列里的
// 下一首（仍存在于队列且不是当前曲）；找不到则清空，交给 ended 走常规 pickNext
// removedKeys 为被删歌曲的复合主键（keyOf）集合，不会错判同 id 异平台。
function revalidatePendingNext(prevQueue: Song[], removedKeys: Set<string>) {
  if (!pendingNext || !removedKeys.has(keyOf(pendingNext))) return
  const from = prevQueue.findIndex((s) => sameSong(s, pendingNext))
  if (from === -1) {
    pendingNext = null
    return
  }
  for (let k = 1; k <= prevQueue.length; k++) {
    const cand = prevQueue[(from + k) % prevQueue.length]
    if (removedKeys.has(keyOf(cand))) continue
    if (sameSong(cand, currentSong)) continue
    if (queue.some((q) => sameSong(q, cand))) {
      pendingNext = cand
      return
    }
  }
  pendingNext = null
}

/** 从队列移除；若移除的是当前歌曲则顺延播放下一首 */
function removeFromQueue(key: string) {
  const idx = queue.findIndex((s) => keyOf(s) === key)
  if (idx === -1) return
  const removingCurrent = currentSong ? keyOf(currentSong) === key : false
  // 记录删除前队列里该曲的下一首，供移除当前曲后续播
  const wasNext = removingCurrent ? queue[(idx + 1) % queue.length] : undefined
  const prevQueue = queue
  queue = queue.filter((s) => keyOf(s) !== key)
  persistQueue()
  emit()
  revalidatePendingNext(prevQueue, new Set([key]))
  if (!removingCurrent) return
  if (queue.length === 0) {
    // 移空了：停下
    stopAudio()
    currentSong = null
    playing = false
    currentTime = 0
    duration = 0
    lyrics = []
    pendingNext = null
    pendingRandom = false
    emit()
    return
  }
  // 按当前播放器模式决定续播目标；顺序/循环指向删除前的下一首
  if (mode === 'shuffle') {
    pendingRandom = true
    pendingNext = null
  } else if (wasNext && !sameSong(wasNext, currentSong)) {
    pendingNext = wasNext
    pendingRandom = false
  } else {
    pendingNext = queue[0]
    pendingRandom = false
  }
}

/** 批量移除队列；keys 为复合主键数组。若包含当前歌曲则顺延播放下一首 */
function removeManyFromQueue(keys: string[]) {
  if (keys.length === 0) return
  const set = new Set(keys)
  const removingCurrent = currentSong ? set.has(keyOf(currentSong)) : false
  // 记录删除前队列里当前曲的下一首，供移除当前曲后续播
  const curIdx =
    removingCurrent && currentSong ? queue.findIndex((s) => sameSong(s, currentSong)) : -1
  const wasNext = curIdx >= 0 ? queue[(curIdx + 1) % queue.length] : undefined
  const prevQueue = queue
  queue = queue.filter((s) => !set.has(keyOf(s)))
  persistQueue()
  emit()
  revalidatePendingNext(prevQueue, set)
  if (!removingCurrent) return
  if (queue.length === 0) {
    // 移空了：停下
    stopAudio()
    currentSong = null
    playing = false
    currentTime = 0
    duration = 0
    lyrics = []
    pendingNext = null
    pendingRandom = false
    emit()
    return
  }
  // 按当前播放模式决定播完后的续播目标
  if (mode === 'shuffle') {
    pendingRandom = true
    pendingNext = null
  } else if (wasNext && !set.has(keyOf(wasNext))) {
    pendingNext = wasNext
    pendingRandom = false
  } else {
    pendingNext = queue[0]
    pendingRandom = false
  }
}

/** 收藏/取消收藏。传完整 Song，按「平台:编号」复合主键去重切换（兼容同 id 异平台）。 */
function toggleFavorite(song: Song) {
  const key = keyOf(song)
  if (favorites.some((s) => keyOf(s) === key)) {
    favorites = favorites.filter((s) => keyOf(s) !== key)
  } else {
    favorites = [...favorites, song]
  }
  persistFavorites()
  emit()
}

// ── 自建歌单 ──
// 「我的收藏」由 favorites 直接充当（点 ♥ 默认进收藏），自建歌单单独持久化。
// 同一首歌允许同时存在于多张歌单，与主流音乐 App 行为一致。

/** 新建歌单；名称为空返回 null。返回实例便于调用方立即选中它 */
function createPlaylist(name: string): Playlist | null {
  const n = name.trim()
  if (!n) return null
  const pl: Playlist = {
    id: `pl_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    name: n,
    songs: [],
  }
  playlists = [...playlists, pl]
  persistPlaylists()
  emit()
  return pl
}

/** 删除自建歌单（不影响「我的收藏」与播放队列） */
function deletePlaylist(id: string) {
  if (!playlists.some((p) => p.id === id)) return
  playlists = playlists.filter((p) => p.id !== id)
  persistPlaylists()
  emit()
}

/** 重命名歌单；空名或 id 不存在则忽略 */
function renamePlaylist(id: string, name: string) {
  const n = name.trim()
  if (!n || !playlists.some((p) => p.id === id)) return
  playlists = playlists.map((p) => (p.id === id ? { ...p, name: n } : p))
  persistPlaylists()
  emit()
}

/** 把歌曲加入歌单（按复合主键去重） */
function addToPlaylist(pid: string, song: Song) {
  const pl = playlists.find((p) => p.id === pid)
  if (!pl || pl.songs.some((s) => sameSong(s, song))) return
  playlists = playlists.map((p) => (p.id === pid ? { ...p, songs: [...p.songs, song] } : p))
  persistPlaylists()
  emit()
}

/** 从歌单移除歌曲 */
function removeFromPlaylist(pid: string, songKey: string) {
  const pl = playlists.find((p) => p.id === pid)
  if (!pl || !pl.songs.some((s) => keyOf(s) === songKey)) return
  playlists = playlists.map((p) =>
    p.id === pid ? { ...p, songs: p.songs.filter((s) => keyOf(s) !== songKey) } : p,
  )
  persistPlaylists()
  emit()
}

export function usePlayer() {
  const state = useSyncExternalStore(subscribe, getSnapshot)

  return {
    ...state,
    play,
    pause,
    toggle,
    next,
    prev,
    seek,
    setVolume,
    setMode,
    cycleMode,
    loadAndPlay,
    playList,
    addToQueue,
    removeFromQueue,
    removeManyFromQueue,
    clearQueue,
    toggleFavorite,
    createPlaylist,
    deletePlaylist,
    renamePlaylist,
    addToPlaylist,
    removeFromPlaylist,
    searchSongs,
    fetchToplists,
    fetchToplistSongs,
  }
}
