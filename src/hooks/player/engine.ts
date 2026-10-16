// 播放引擎（重构 P1 步骤 8）。
//
// 定位：播放控制与取源编排 —— loadAndPlay / play / pause / toggle / next / prev /
// seek / setVolume / setMode / cycleMode / stopAudio / playList / pickNext，外加洗牌、
// 自动跳歌延迟，以及「队列变空→停播、加入即播」这类需要引擎侧副作用的队列编排。
//
// 层级：引擎 → { state(读写 playerState), queueStore(队列数据), musicApi, lyric,
// analyser, playStats, persistence }。引擎不 import React、不 import 壳层，状态变更
// 统一走 markDirty() / markPosition() 桥通知壳层重建快照 / 推送进度。壳层 → 引擎。
import { keyOf, sameSong } from './types'
import type { PlayMode, Song, UrlFailureReason, UrlResult } from './types'
import { markDirty, markPosition, playerState } from './state'
import { saveQueue, saveVolume } from './persistence'
import { fetchSongUrl } from '../../lib/musicApi'
import { fetchLyrics } from './lyric'
import { attachAnalyser, audioContextState, releaseAnalyser } from './analyser'
import { pauseTrack, stopTrack, trackPlay } from '../../lib/playStats'
import * as queueStore from './queueStore'

const FAILURE_TEXT: Record<UrlFailureReason, string> = {
  'preview-only': '这首只有试听片段，没有完整版',
  network: '网络异常，检查连接',
  upstream: '音源接口异常，稍后再试',
  missing: '这首歌暂时没有免费音源',
  // 与 network 分开：本地写盘失败时网络其实正常，提示「检查连接」会把人引偏。
  disk: '无法写入本地缓存，请检查磁盘空间与目录权限',
}

/**
 * 本轮自动跳歌已试过（且取源失败）的歌曲主键集合。
 *
 * 为什么不用原来的「自增计数 > 队列长度」：计数与队列长度是两条独立变化的量，
 * 用户在自动跳歌过程中删歌会让队列变短，计数可能瞬间超过新长度而**提前**报
 * 「队列里的歌都找不到音源」，此时其实还有没试过的歌；队列变长则反之放宽上限。
 * 改成按主键记「试过哪些」后，判定与队列增删解耦，且天然去重（同一首不会被
 * 试两次）。遍历完所有歌（tried.size >= queue.length）才认定全无音源。
 */
const triedNoSource = new Set<string>()

/** 清空「已试无源」记录（主动播放 / 清空队列 / 成功取到源时调用） */
function resetTriedNoSource() {
  triedNoSource.clear()
  playerState.autoSkipCount = 0
}

/** 跳歌提示的自动清除定时器（避免提示永久留在界面上） */
let noticeTimer: ReturnType<typeof setTimeout> | null = null
const NOTICE_HOLD_MS = 6000

/** 提示保留数秒后自动清除；期间若有新提示则重新计时 */
function clearNoticeLater() {
  if (noticeTimer) clearTimeout(noticeTimer)
  noticeTimer = setTimeout(() => {
    noticeTimer = null
    if (playerState.notice) {
      playerState.notice = ''
      markDirty()
    }
  }, NOTICE_HOLD_MS)
}

// 当前音频元素（引擎独占持有）
let audio: HTMLAudioElement | null = null

/**
 * 拆解并释放当前音频（切歌 / 停播 / 清空队列共用）。
 *
 * 为什么不是「pause() + src = ''」——修复「每切一首歌都出现一次 audio error 假失败」：
 *   给 src 赋空串会让浏览器把空串按文档地址解析，从而触发一次
 *   MEDIA_ERR_SRC_NOT_SUPPORTED(4) 的 error 事件。旧写法虽靠 `audio !== a` 守卫
 *   拦住了后续动作，但该事件仍会先打到 console.warn，日志里就成了
 *   「每首歌切换都报加载失败，紧接着新歌又成功 loadedmetadata + play()」。
 *   这里改为 removeAttribute('src') + load()（回到「无源」态，不产生 error）。
 *
 * 顺带 releaseAnalyser()：attachAnalyser 每首歌都会新建 MediaElementSource，
 * 换歌时不释放就会在同一 AudioContext 上累积永久连到 destination 的节点。
 */
function disposeAudio() {
  const a = audio
  // 先摘掉引擎引用：无论浏览器同步还是异步派发事件，后续处理器都会被
  // `audio !== a` 守卫挡下，不会误触发自动跳歌。
  audio = null
  if (a) {
    a.pause()
    a.removeAttribute('src')
    a.load()
  }
  releaseAnalyser()
}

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
    // 延迟期内用户可能已把这歌从队列删掉：此时不能再 loadAndPlay —— 它会把
    // 已删的歌重新追加进队列并持久化（幽灵复活）。仅在目标仍在队列时才继续。
    if (!playerState.queue.some((q) => sameSong(q, song))) {
      // 之前这里静默 return，续播在「目标已被删」时会无声失效，用户只看到
      // 播放停了却不知为何。补一条可见提示，让「为什么不自动续播」有迹可循。
      playerState.notice = `《${song.name}》已不在队列，自动续播已取消`
      markDirty()
      clearNoticeLater()
      return
    }
    loadAndPlay(song)
  }, AUTO_FALLBACK_DELAY_MS)
}

// 持久化统一走 player/persistence
function persistQueue() {
  saveQueue(playerState.queue)
}

function persistVolume() {
  saveVolume(playerState.volume)
}

// ── 随机（洗牌）播放 ──
// 随机模式「上一曲」的历史栈：记录每次「下一曲」离开时所处歌曲的**复合主键**。
//
// 为什么不存数组下标：队列增删会让下标整体前移/失效，历史随即漂移到别的歌上。
// 实测（队列 A,B,C,D，从 B 走到 D 后删掉 A）：期望 prev() 回到 B，实际回到 C。
// 主键在队列增删下保持稳定，且「该歌已被删」可被识别出来继续向前回溯。
let shuffleHistory: string[] = []

/** 随机模式「下一曲」时把当前曲主键压栈，供 prev 回溯真正的上一首 */
function noteShuffleForward() {
  const q = playerState.queue
  const cur = playerState.currentSong
  // 当前曲已不在队列（幽灵态）时不记：记了也回溯不到，只会污染栈
  if (!cur || !q.some((s) => sameSong(s, cur))) return
  shuffleHistory.push(keyOf(cur))
  // 只保留最近一个队列长度量的历史，避免长会话下无限增长
  if (shuffleHistory.length > q.length) shuffleHistory.splice(0, shuffleHistory.length - q.length)
}

// 生成一次全列表洗牌（Fisher-Yates），随机模式下按 shuffleOrder 顺序播放，
// 播完一轮重新洗牌，保证一轮内不重复、不跳过任何一首。
function buildShuffleOrder() {
  const order = playerState.queue.map((_, i) => i)
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[order[i], order[j]] = [order[j], order[i]]
  }
  playerState.shuffleOrder = order
}

// 手动播放某首歌后调用：以该歌为序列起点，其余歌曲随机排在其后，
// 这样点「下一曲」会从其余歌曲里随机开始，且本轮内不重复当前歌。
function resetShuffleForManual() {
  const q = playerState.queue
  if (playerState.mode !== 'shuffle') return
  // 手动重新起一轮：历史栈随之失效，清空避免 prev 回溯到上一轮的位置
  shuffleHistory = []
  if (q.length <= 1) {
    playerState.shuffleOrder = [0]
    return
  }
  const curIdx = q.findIndex((s) => sameSong(s, playerState.currentSong))
  const rest = q.map((_, i) => i).filter((i) => i !== curIdx)
  for (let i = rest.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[rest[i], rest[j]] = [rest[j], rest[i]]
  }
  playerState.shuffleOrder = curIdx === -1 ? rest : [curIdx, ...rest]
}

/**
 * 从历史栈顶回溯出一首**仍在队列中**的上一首，返回 null 表示栈中无可用的。
 * 被删除的历史条目直接丢弃（它已不可能再播），继续向前找。
 */
function popHistoryTarget(): Song | null {
  const q = playerState.queue
  while (shuffleHistory.length > 0) {
    const key = shuffleHistory.pop()!
    const hit = q.find((s) => keyOf(s) === key)
    if (hit) return hit
  }
  return null
}

// 随机模式下取「下一首」在队列中的索引（必要时自动重建序列）
function shufflePickIndex(): number {
  const q = playerState.queue
  const order = playerState.shuffleOrder
  if (q.length <= 1) return 0
  if (order.length !== q.length) buildShuffleOrder()
  const curIdx = q.findIndex((s) => sameSong(s, playerState.currentSong))
  const pos = curIdx === -1 ? -1 : playerState.shuffleOrder.indexOf(curIdx)
  if (pos !== -1 && pos < playerState.shuffleOrder.length - 1)
    return playerState.shuffleOrder[pos + 1]
  buildShuffleOrder()
  if (playerState.shuffleOrder[0] !== curIdx) return playerState.shuffleOrder[0]
  if (playerState.shuffleOrder.length > 1) {
    ;[playerState.shuffleOrder[0], playerState.shuffleOrder[1]] = [
      playerState.shuffleOrder[1],
      playerState.shuffleOrder[0],
    ]
    return playerState.shuffleOrder[0]
  }
  return playerState.shuffleOrder[0]
}

/** 随机模式下取「下一首」 */
function pickNext(): Song | null {
  const q = playerState.queue
  if (!playerState.currentSong || q.length === 0) return null
  if (playerState.mode === 'shuffle') {
    const idx = shufflePickIndex()
    noteShuffleForward()
    return q[idx]
  }
  const idx = q.findIndex((s) => sameSong(s, playerState.currentSong))
  if (idx === -1) return q[0]
  return q[(idx + 1) % q.length]
}

/**
 * 取下一首**尚未试过**的歌曲（自动跳歌用）。
 * pickNext 可能绕回已判定无源的那几首，导致同一首被反复重试；
 * 这里从当前曲之后顺序找第一首不在 triedNoSource 里的歌。
 */
function pickUntried(): Song | null {
  const q = playerState.queue
  if (q.length === 0) return null
  const cur = q.findIndex((s) => sameSong(s, playerState.currentSong))
  const start = cur === -1 ? 0 : cur
  for (let k = 1; k <= q.length; k++) {
    const cand = q[(start + k) % q.length]
    if (!triedNoSource.has(keyOf(cand))) return cand
  }
  return null
}

/**
 * 播放整个列表（榜单 / 歌单「播放全部」）。
 * 保留当前播放模式（顺序 / 单曲循环 / 随机），从列表第一首开始播。
 * 列表为空时不做任何事。
 */
export function playList(list: Song[]) {
  if (list.length === 0) return
  loadAndPlay(list[0], list, true)
}

/**
 * 取源并在失败时回退到同歌的其它平台音源。
 * 搜索结果已按「曲名+歌手」跨平台去重，song.sources 收集了各平台 id；
 * 当首选平台（song.source）无源时，依次尝试其余平台，命中即用。
 *
 * **不在本函数里写 playerState**：它在 await 之后、loadAndPlay 的 seq 校验之前执行，
 * 若此时用户已切歌，写入会覆盖新歌的 currentSong（表现为「在放 B 却显示 A」）。
 * 故只把「命中哪个来源」作为结果返回，由已通过 seq 校验的调用方统一落状态。
 */
async function resolveAudioWithFallback(song: Song): Promise<{ result: UrlResult; hit?: Song }> {
  const primary: Song['source'] = song.source ?? 'netease'
  const candidates: Array<{ id: number | string; source: Song['source'] }> = song.sources
    ? [...song.sources].sort((a, b) => (a.source === primary ? -1 : b.source === primary ? 1 : 0))
    : [{ id: song.id, source: primary }]

  let last: UrlResult = { url: null, reason: 'missing' }
  for (const c of candidates) {
    const probe: Song = { ...song, id: c.id, source: c.source }
    const r = await fetchSongUrl(probe)
    if (r.url) {
      // 命中非首选平台时一并回传该来源身份，供调用方在校验通过后同步 currentSong
      return { result: r, hit: c.source !== primary ? probe : undefined }
    }
    last = r
  }
  return { result: last }
}

export async function loadAndPlay(song: Song, list?: Song[], manual = false) {
  clearAutoDelay()
  // 主动播放视为新一轮：清空「已试无源」记录；用户主动点的歌不该再显示
  // 上一轮的「已跳过」提示，故一并清掉（自动跳歌走 manual=false，不受影响）
  if (manual) {
    resetTriedNoSource()
    playerState.notice = ''
  }
  const seq = ++playerState.loadSeq
  // 任何新的主动播放都作废此前「删除当前曲后待播」的续播目标
  playerState.pendingNext = null
  playerState.pendingRandom = false

  disposeAudio()
  if (list && list.length > 0) {
    playerState.queue = [...list]
    persistQueue()
  } else {
    // 未显式重置队列时，把当前要播的歌补进队列（去重）。
    // 这样「立即播放」的歌会出现在队列里，且自动切歌/切歌后播放过的歌都保留在列，
    // 不会因切歌而从列表消失。
    if (!playerState.queue.some((q) => sameSong(q, song))) {
      playerState.queue = [...playerState.queue, song]
      persistQueue()
    }
  }
  playerState.loadingUrlId = song.id
  // 切歌前先结算当前活跃聆听段的收听时长统计，再切到新歌
  stopTrack()
  playerState.currentSong = song
  playerState.playing = false
  playerState.currentTime = 0
  playerState.duration = song.duration ?? 0
  playerState.lyrics = []
  playerState.error = ''
  markDirty()
  // currentTime 已归零，进度通道必须同步：否则切歌瞬间进度条残留上一首的位置
  markPosition()

  if (manual) resetShuffleForManual()

  // 取源：先试当前平台；失败则回退同歌在其它平台的备选音源
  // （搜索去重后 song.sources 收集了各平台 id，可在它们间择优）。
  // 歌词先按原始身份并行拉取；仅当回退命中非首选平台时，再按最终身份重取（见下）。
  const lyricsPromise = fetchLyrics(song.id, song.source ?? 'netease')
  const resolved = await resolveAudioWithFallback(song)
  const urlResult = resolved.result
  // 取源期间用户已点了别的歌：本次结果整体作废，不再创建 Audio（防双音频/跳歌）
  if (seq !== playerState.loadSeq) return
  let lyricsResult = await lyricsPromise
  // 上面这个 await 又是一个挂起点：歌词拉取是网络请求（可能数百毫秒），
  // 期间用户完全可能点了别的歌。此处必须重新校验，否则下面的队列改写会作用在
  // 新一轮的状态上——把新歌队列里恰好 sameSong 的那一项替换成旧歌身份并落盘。
  // 校验必须在**写 playerState 之前**，写在 if 内部为时已晚。
  if (seq !== playerState.loadSeq) return
  if (resolved.hit) {
    // 命中非首选平台（此刻才安全地同步曲目身份，已确认本轮未被更晚的请求取代）：
    // currentSong 与队列身份必须一起替换。只换 currentSong 会让队列里仍是原始身份，
    // 于是队列页把在播曲误判为幽灵态、next()/prev() 也 findIndex 不到而跳回队首。
    playerState.queue = playerState.queue.map((q) => (sameSong(q, song) ? resolved.hit! : q))
    persistQueue()
    playerState.currentSong = resolved.hit
    // 音频来自非首选平台：歌词改用最终身份取，避免音频/歌词来源不一致
    lyricsResult = await fetchLyrics(resolved.hit.id, resolved.hit.source ?? 'netease')
    if (seq !== playerState.loadSeq) return
  }
  playerState.loadingUrlId = null
  playerState.lyrics = lyricsResult
  markDirty()

  if (!urlResult.url) {
    // 记录「这首试过了」。判定改为「队列里是否还有未试过的歌」，不再用
    // 「试过的主键数 >= 队列长度」：用户边听边删时，已删歌曲的主键仍留在集合里，
    // 会把长度差填满而提前报「都找不到音源」，其实还有没试过的歌。
    // 按队列现存歌曲逐个判断后，判定与队列增删彻底解耦。
    triedNoSource.add(keyOf(song))
    playerState.autoSkipCount = triedNoSource.size
    const untried = playerState.queue.filter((s) => !triedNoSource.has(keyOf(s)))
    if (untried.length === 0) {
      playerState.error = '队列里的歌都找不到音源，换几首试试'
      playerState.notice = ''
      resetTriedNoSource()
      markDirty()
      return
    }
    const target = pickNext()
    // 跳过的目标若也已试过，pickNext 会绕回它 —— 换一个未试过的
    const fresh = target && !triedNoSource.has(keyOf(target)) ? target : pickUntried()
    if (fresh && !sameSong(fresh, song)) {
      // 可见提示：告诉用户「为什么突然切歌」，而不是让错误一闪而过。
      // 设完提示立刻标脏，否则要等 scheduleAutoPlay 的 2.6s 延迟后的下一次
      // 状态变化才可见，提示会在延迟期内缺席。
      playerState.notice = `《${song.name}》${FAILURE_TEXT[urlResult.reason ?? 'missing']}，已跳过`
      markDirty()
      scheduleAutoPlay(fresh)
    } else {
      // 无处可去：把具体原因摆给用户
      playerState.error = FAILURE_TEXT[urlResult.reason ?? 'missing']
      markDirty()
    }
    return
  }
  resetTriedNoSource()

  const a = new Audio(urlResult.url)
  a.volume = playerState.volume
  audio = a
  console.debug(`[dbg] 创建 audio src=${urlResult.url} volume=${a.volume} muted=${a.muted}`)

  // 音源加载失败（403 / VIP 限制 / CDN 掉线 / 音频损坏）时自动切下一首。
  // 必须在 attachAnalyser **之前**注册：它是异步的（内部 await resume），
  // 期间元素若加载失败，晚注册就会漏掉这次 error，自动跳歌与错误提示都无从触发。
  a.addEventListener('error', (e) => {
    console.warn('[dbg] audio error 事件(加载失败):', e)
    if (audio !== a) return
    // 与 ended 一致先兑现「删除当前曲后续播」的约定：
    // 否则当前曲已从队列删除（幽灵态）时 pickNext 会因找不到它而跳回队首
    const postponed = playerState.pendingNext
    playerState.pendingNext = null
    // 音频出错：自动跳到下一首（不从头重播当前曲）
    const target =
      postponed && playerState.queue.some((q) => sameSong(q, postponed)) ? postponed : pickNext()
    // 判重必须用**当前实际身份** currentSong，而非回退前的闭包 `song`：
    // 取源回退命中时 currentSong/队列已被替换成 resolved.hit，若仍拿旧 `song` 比，
    // 「target 其实就是当前这首」会被误判为不同曲而重复调度续播（跳曲/重播）。
    const cur = playerState.currentSong
    if (target && !sameSong(target, cur)) scheduleAutoPlay(target)
    else {
      // 出错停在这里：结算活跃聆听段，避免墙钟时长被灌进下一首
      stopTrack()
      playerState.error = '音频加载失败，重试或换个歌'
      playerState.playing = false
      markDirty()
    }
  })

  // 接入 AnalyserNode 驱动真实频谱律动（createMediaElementSource 会把音频
  // 路由进图里，必须在首次 play 前接一次；重复调用会抛错，故用 guard）。
  // 跨域直链不能进图（CORS 会把输出归零、播放无声且路由无法撤销）：桌面端
  // 播本地缓存文件必安全；Web 端仅当源为同源代理（/api/audio）时接入。
  let sameOriginUrl: boolean
  try {
    sameOriginUrl = new URL(urlResult.url, location.href).origin === location.origin
  } catch {
    sameOriginUrl = false
  }
  // 传入「是否仍是当前音频」的校验：attachAnalyser 内部 await resume 期间用户
  // 可能已切歌（audio 已指向新元素或为空），此时不能再为旧元素建图，否则会留下
  // 一个永不释放的 source 节点。
  if (window.guaq?.isDesktop || sameOriginUrl) await attachAnalyser(a, () => audio === a)

  a.play()
    .then(() => {
      // play() 是异步的：结算前用户可能已切歌（audio 已换/已空）。此时若继续写
      // 状态，会把「新歌」标成 playing 并把统计记到旧歌上。与 error/timeupdate
      // 等处理器保持一致，先做身份守卫。
      if (audio !== a) return
      playerState.playing = true
      playerState.error = ''
      // 真正出声后再清跳歌提示，让用户有机会看清「刚才跳过了什么」。
      // 延迟清除：立刻清会让提示在同一帧内出现又消失。
      clearNoticeLater()
      // 统计身份用**当前实际曲目**：回退命中时 currentSong 已是 resolved.hit，
      // 用闭包 `song`（回退前身份）会把播放记到错误的 key 上。
      const cur = playerState.currentSong ?? song
      trackPlay({
        key: keyOf(cur),
        name: cur.name,
        artist: cur.artists ?? '',
        duration: cur.duration,
        cover: cur.cover,
      })
      console.debug(
        `[dbg] play() 成功 currentTime=${a.currentTime} paused=${a.paused} state=${audioContextState()}`,
      )
      markDirty()
    })
    .catch((err) => {
      // 同 then：已被替换的旧元素不应再改状态（否则会把新歌误标为暂停）
      if (audio !== a) return
      // 自动播放被浏览器拦截等场景：保持暂停态，用户可再次点击播放重试
      playerState.playing = false
      console.warn('[dbg] play() 被拒/失败:', err?.name, err?.message)
      markDirty()
    })

  // 节流 timeupdate：原生每秒触发 4~60 次不等，节流到 250ms 一次。
  // 高频 tick 只走 position 独立通道（不打扰全量快照订阅方），低频状态变化仍走 markDirty()
  let lastEmit = 0
  a.addEventListener('timeupdate', () => {
    // 元素已被换歌/停播替换时，其残余事件不应再写状态（进度会串到新歌上）
    if (audio !== a) return
    playerState.currentTime = a.currentTime
    const now = performance.now()
    if (now - lastEmit >= 250) {
      lastEmit = now
      markPosition()
    }
  })
  a.addEventListener('ended', () => {
    if (audio !== a) return
    const postponed = playerState.pendingNext
    playerState.pendingNext = null
    const randomize = playerState.pendingRandom
    playerState.pendingRandom = false
    // 做了一个删除当前曲的续播约定：即使单曲循环也播完续播，不卡在已删曲上
    if (!postponed && !randomize && playerState.mode === 'loop' && audio) {
      // 单曲循环重播：本次从头重新播放算又一次播放，计入统计（force 重计次）
      audio.currentTime = 0
      audio.play().catch(() => {})
      // 进度回到 0 必须同步进度通道，否则进度条会停在末尾直到下一次 timeupdate
      markPosition()
      if (playerState.currentSong)
        trackPlay(
          {
            key: keyOf(playerState.currentSong),
            name: playerState.currentSong.name,
            artist: playerState.currentSong.artists ?? '',
            duration: playerState.currentSong.duration,
            cover: playerState.currentSong.cover,
          },
          true,
        )
      return
    }
    // 随机模式下从保留队列重新随机一首，且不选刚删的当前曲
    let target: Song | null = postponed
    if (!target && randomize && playerState.queue.length > 0) {
      buildShuffleOrder()
      target = playerState.queue[playerState.shuffleOrder[0]] ?? null
      if (target && sameSong(target, playerState.currentSong)) {
        target = playerState.queue[playerState.shuffleOrder[1]] ?? playerState.queue[0] ?? null
      }
    }
    if (!target && !randomize) target = pickNext()
    if (target) scheduleAutoPlay(target)
    else {
      // 队列播完停下：结算活跃聆听段，否则墙钟时长会被算进下一次播放
      stopTrack()
      playerState.playing = false
      playerState.currentTime = 0
      markDirty()
      // 播完停下时进度归零，同步进度通道
      markPosition()
    }
  })
  a.addEventListener('loadedmetadata', () => {
    if (audio !== a) return
    // 流媒体的 metadata 未就绪时 duration 可能是 Infinity（`Infinity || x` 会
    // 保留 Infinity，导致界面显示 "Infinity:NaN" 且 seek 抛错），必须显式兜底。
    playerState.duration = Number.isFinite(a.duration) ? a.duration : (song.duration ?? 0)
    console.debug(
      `[dbg] loadedmetadata duration=${a.duration} fragments=${a.seekable?.length ?? 0} readyState=${a.readyState}`,
    )
    markDirty()
  })
  a.addEventListener('playing', () => {
    console.debug(`[dbg] playing 事件触发（真正出声）time=${a.currentTime}`)
  })
}

export function play() {
  // 无 audio 说明还没取到源（取源中/失败）。此时按键若静默无反应，用户会以为
  // 播放器卡死。给出可见提示：有当前曲则提示「仍在加载」，否则提示「请先选歌」。
  if (!audio) {
    if (playerState.loadingUrlId !== null) {
      playerState.notice = '音源仍在加载，请稍候'
    } else if (playerState.error) {
      playerState.notice = playerState.error
    } else {
      playerState.notice = '请先从列表中选择一首歌'
    }
    markDirty()
    clearNoticeLater()
    return
  }
  const a = audio
  a.play()
    .then(() => {
      // 与 loadAndPlay 的 play() 一致：结算前可能已切歌，先做身份守卫
      if (audio !== a) return
      playerState.playing = true
      if (playerState.currentSong)
        trackPlay({
          key: keyOf(playerState.currentSong),
          name: playerState.currentSong.name,
          artist: playerState.currentSong.artists ?? '',
          duration: playerState.currentSong.duration,
          cover: playerState.currentSong.cover,
        })
      markDirty()
    })
    .catch(() => {})
}

export function pause() {
  if (!audio) return
  audio.pause()
  playerState.playing = false
  // 只结算已听秒数并停表，保留活跃段：这样恢复播放时 trackPlay 认出同一段，
  // 不会把一次收听重复计成多次（原来此处 stopTrack 会清空 active 而失去该守卫）。
  pauseTrack()
  markDirty()
}

export function toggle() {
  if (playerState.playing) pause()
  else play()
}

export function next() {
  const q = playerState.queue
  if (!playerState.currentSong || q.length === 0) return
  let target: Song
  if (playerState.mode === 'shuffle') {
    const idx = shufflePickIndex()
    noteShuffleForward()
    target = q[idx]
  } else {
    const idx = q.findIndex((s) => sameSong(s, playerState.currentSong))
    target = idx === -1 ? q[0] : q[(idx + 1) % q.length]
  }
  loadAndPlay(target)
}

export function prev() {
  const q = playerState.queue
  if (!playerState.currentSong || q.length === 0) return
  let target: Song | null
  if (playerState.mode === 'shuffle') {
    // 优先回溯历史栈里「真正上一首」：栈里存的是主键，故需在队列里按身份查找。
    // 找不到说明该歌已被删除——继续向前回溯，而不是随便挑一首（历史栈里更早的
    // 条目才是用户实际听过的上一首）。全部失效时再回落到洗牌序。
    target = popHistoryTarget()
    if (!target) {
      if (q.length <= 1) {
        target = q[0]
      } else {
        // 无有效历史（如本轮首次按上一曲）：回落到按当前洗牌序列取前一首
        if (playerState.shuffleOrder.length !== q.length) buildShuffleOrder()
        const curIdx = q.findIndex((s) => sameSong(s, playerState.currentSong))
        const pos = curIdx === -1 ? -1 : playerState.shuffleOrder.indexOf(curIdx)
        if (pos === -1) {
          target = q[shufflePickIndex()]
        } else {
          // shuffleOrder 是「队列下标」的排列，pos 只是它在序列里的位置，
          // 必须再经 shuffleOrder 映射回队列下标。直接用 (pos-1) 当下标会取到
          // 错误曲目（乱序后 pos 与 q 下标几乎必然不同）。
          const prevPos =
            (pos - 1 + playerState.shuffleOrder.length) % playerState.shuffleOrder.length
          target = q[playerState.shuffleOrder[prevPos]]
        }
      }
    }
  } else {
    const idx = q.findIndex((s) => sameSong(s, playerState.currentSong))
    target = idx === -1 ? q[0] : q[(idx - 1 + q.length) % q.length]
  }
  // q 非空已在上方保证，两个分支都必然取到一首；此守卫只为满足类型收窄
  if (target) loadAndPlay(target)
}

export function setVolume(v: number) {
  playerState.volume = v
  if (audio) audio.volume = v
  persistVolume()
  markDirty()
}

export function seek(t: number) {
  // 非有限值必须挡在赋值之前：duration 为 Infinity 时按比例算出的位置可能是
  // Infinity/NaN，赋给 audio.currentTime 会按规范抛 TypeError。
  if (!Number.isFinite(t)) return
  // 无音频时不能只改 playerState.currentTime：那会让进度条「看起来跳了」但实际没动，
  // 属于静默丢弃式的坏交互。改为给出可见提示，让用户知道此刻拖动无效。
  if (!audio) {
    playerState.notice = '音频尚未就绪，暂时无法调整进度'
    markDirty()
    clearNoticeLater()
    return
  }
  audio.currentTime = t
  playerState.currentTime = t
  // 只推高频进度通道，不走 markDirty 全量快照：拖动时每个 pointermove 都会调用
  // seek，而 Snapshot 并不含 currentTime——markDirty 广播的内容与 seek 无关，
  // 却会让所有全量快照订阅方（列表、标题栏等）每次 move 都重渲染。currentTime
  // 本身由 markPosition 通道送达进度条，语义与开销都更合适。
  markPosition()
}

/**
 * 读取**实时**播放位置（秒），供逐帧动效使用。
 *
 * 为什么不能直接用 playerState.currentTime：它只在 timeupdate 事件里更新
 * （原生 4~60Hz 且不均匀），拿它做行内渐进填充会一顿一顿。这里直接读
 * audio.currentTime，浏览器保证其与音频时钟同步，rAF 里可拿到平滑值。
 * 未播放 / 无音频时回退到 playerState.currentTime（拖动进度条后仍能即时反映）。
 */
export function getLiveTime(): number {
  if (audio && !audio.paused) return audio.currentTime
  return playerState.currentTime
}

export function setMode(m: PlayMode) {
  playerState.mode = m
  if (m === 'shuffle') resetShuffleForManual()
  markDirty()
}

export function cycleMode() {
  const order: PlayMode[] = ['order', 'shuffle', 'loop']
  playerState.mode = order[(order.indexOf(playerState.mode) + 1) % order.length]
  if (playerState.mode === 'shuffle') resetShuffleForManual()
  markDirty()
}

/** 停止并释放当前音频（含断开频谱节点，避免节点在同一 AudioContext 上累积） */
function stopAudio() {
  disposeAudio()
}

// ── 队列增删编排：数据变更委托 queueStore，引擎负责停播/复位/加入即播 ──
// 队列数据层（queueStore）不 import 引擎，故依赖方向恒为 引擎 → queueStore。

/** 清空队列并停止播放 */
export function clearQueue() {
  clearAutoDelay()
  // 作废在途取源：loadAndPlay 在 await 取源/歌词后会用 `seq !== loadSeq` 判定本轮
  // 是否已被取代。清空队列必须自增 loadSeq，否则「取源中 → 清空队列」这条竞态下
  // 在途结果会通过校验并重新创建 Audio、把已清空的队列重新填上，出现幽灵复活。
  ++playerState.loadSeq
  // 队列清空后「已试无源」记录随之失效（其键对应的歌已不在列），一并清掉，
  // 避免残留键在下一轮用新队列播放时污染「是否还有未试过的歌」判定。
  resetTriedNoSource()
  // 清空队列：结算活跃聆听段，否则墙钟时长会挂起到下一次播放被一起计入
  stopTrack()
  stopAudio()
  // 先复位标量状态，再由数据层清空队列并标脏（markDirty → 壳层 emit，仅一次渲染）
  playerState.currentSong = null
  playerState.playing = false
  playerState.currentTime = 0
  playerState.duration = 0
  playerState.lyrics = []
  playerState.error = ''
  playerState.notice = ''
  markPosition()
  queueStore.clearQueue()
}

/** 加入队列；若当前无播放歌曲则自动开播 */
export function addToQueue(song: Song) {
  if (!queueStore.addToQueue(song)) return
  if (!playerState.currentSong) loadAndPlay(song, undefined, true)
}

/** 从队列移除；队列被清空（无论是否删的当前曲）即停播并复位 */
export function removeFromQueue(key: string) {
  const { removingCurrent, emptied } = queueStore.removeFromQueue(key)
  // 队列发生增删后，不再维护「已试无源」记录：被删歌曲的键若留在集合里，
  // 会让后续判定误以为「都试过了」。整体清空，交由队列现存歌曲重新判定。
  resetTriedNoSource()
  // emptied 优先：即便删的是非当前曲，只要队列已被清空，也应停播复位（否则「队列空却仍在播」）。
  if (emptied) {
    stopPlaybackForEmptyQueue()
    return
  }
  if (!removingCurrent) return
  stopPlaybackForEmptyQueue()
}

/** 队列已空时的停播复位：作废在途取源 → 结算聆听段 → 停音频 → 复位标量状态并标脏 */
function stopPlaybackForEmptyQueue() {
  // 作废在途取源：若此刻正处于「取源中」，不清 seq 会让在途结果落地后
  // 把已移空的队列重新填上并开播（幽灵复活）。
  ++playerState.loadSeq
  // 结算活跃聆听段，避免墙钟时长灌到下一首
  stopTrack()
  stopAudio()
  playerState.currentSong = null
  playerState.playing = false
  playerState.currentTime = 0
  playerState.duration = 0
  playerState.lyrics = []
  markDirty()
  markPosition()
}

/** 批量移除队列；keys 为复合主键数组。队列被清空（无论是否删的当前曲）即停播并复位 */
export function removeManyFromQueue(keys: string[]) {
  const { removingCurrent, emptied } = queueStore.removeManyFromQueue(keys)
  // 同 removeFromQueue：队列增删后清空「已试无源」记录，避免残留键污染判定。
  resetTriedNoSource()
  // 同 removeFromQueue：emptied 优先，队列清空即停播复位
  if (emptied) {
    stopPlaybackForEmptyQueue()
    return
  }
  if (!removingCurrent) return
  stopPlaybackForEmptyQueue()
}
