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
import type { PlayMode, Song, UrlFailureReason } from './types'
import { markDirty, markPosition, playerState } from './state'
import { saveQueue, saveVolume } from './persistence'
import { fetchSongUrl } from '../../lib/musicApi'
import { fetchLyrics } from './lyric'
import { attachAnalyser, audioContextState, releaseAnalyser } from './analyser'
import { stopTrack, trackPlay } from '../../lib/playStats'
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
  if (playerState.mode === 'shuffle') return q[shufflePickIndex()]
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

  const [urlResult, lyricsResult] = await Promise.all([
    fetchSongUrl(song),
    fetchLyrics(song.id, song.source ?? 'netease'),
  ])
  // 取源期间用户已点了别的歌：本次结果整体作废，不再创建 Audio（防双音频/跳歌）
  if (seq !== playerState.loadSeq) return
  playerState.loadingUrlId = null
  playerState.lyrics = lyricsResult
  markDirty()

  if (!urlResult.url) {
    // 记录「这首试过了」，判定改为「试过的主键数 >= 队列长度」。
    // 与队列增删解耦：用户中途删歌不会让判定提前成立或放宽。
    triedNoSource.add(keyOf(song))
    playerState.autoSkipCount = triedNoSource.size
    if (triedNoSource.size >= playerState.queue.length) {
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
      // 可见提示：告诉用户「为什么突然切歌」，而不是让错误一闪而过
      playerState.notice = `《${song.name}》${FAILURE_TEXT[urlResult.reason ?? 'missing']}，已跳过`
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
  if (window.guaq?.isDesktop || sameOriginUrl) await attachAnalyser(a)

  // 音源加载失败（403 / VIP 限制 / CDN 掉线 / 音频损坏）时自动切下一首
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
    if (target && !sameSong(target, song)) scheduleAutoPlay(target)
    else {
      playerState.error = '音频加载失败，重试或换个歌'
      playerState.playing = false
      markDirty()
    }
  })

  a.play()
    .then(() => {
      playerState.playing = true
      playerState.error = ''
      // 真正出声后再清跳歌提示，让用户有机会看清「刚才跳过了什么」。
      // 延迟清除：立刻清会让提示在同一帧内出现又消失。
      clearNoticeLater()
      trackPlay({ key: keyOf(song), name: song.name, artist: song.artists ?? '' })
      console.debug(
        `[dbg] play() 成功 currentTime=${a.currentTime} paused=${a.paused} state=${audioContextState()}`,
      )
      markDirty()
    })
    .catch((err) => {
      // 自动播放被浏览器拦截等场景：保持暂停态，用户可再次点击播放重试
      playerState.playing = false
      console.warn('[dbg] play() 被拒/失败:', err?.name, err?.message)
      markDirty()
    })

  // 节流 timeupdate：原生每秒触发 4~60 次不等，节流到 250ms 一次。
  // 高频 tick 只走 position 独立通道（不打扰全量快照订阅方），低频状态变化仍走 markDirty()
  let lastEmit = 0
  a.addEventListener('timeupdate', () => {
    playerState.currentTime = a.currentTime
    const now = performance.now()
    if (now - lastEmit >= 250) {
      lastEmit = now
      markPosition()
    }
  })
  a.addEventListener('ended', () => {
    const postponed = playerState.pendingNext
    playerState.pendingNext = null
    const randomize = playerState.pendingRandom
    playerState.pendingRandom = false
    // 做了一个删除当前曲的续播约定：即使单曲循环也播完续播，不卡在已删曲上
    if (!postponed && !randomize && playerState.mode === 'loop' && audio) {
      // 单曲循环重播：本次从头重新播放算又一次播放，计入统计（force 重计次）
      audio.currentTime = 0
      audio.play().catch(() => {})
      if (playerState.currentSong)
        trackPlay(
          {
            key: keyOf(playerState.currentSong),
            name: playerState.currentSong.name,
            artist: playerState.currentSong.artists ?? '',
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
      playerState.playing = false
      playerState.currentTime = 0
      markDirty()
      // 播完停下时进度归零，同步进度通道
      markPosition()
    }
  })
  a.addEventListener('loadedmetadata', () => {
    playerState.duration = a.duration || song.duration || 0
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
  if (!audio) return
  audio
    .play()
    .then(() => {
      playerState.playing = true
      if (playerState.currentSong)
        trackPlay({
          key: keyOf(playerState.currentSong),
          name: playerState.currentSong.name,
          artist: playerState.currentSong.artists ?? '',
        })
      markDirty()
    })
    .catch(() => {})
}

export function pause() {
  if (!audio) return
  audio.pause()
  playerState.playing = false
  stopTrack()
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
    target = q[shufflePickIndex()]
  } else {
    const idx = q.findIndex((s) => sameSong(s, playerState.currentSong))
    target = idx === -1 ? q[0] : q[(idx + 1) % q.length]
  }
  loadAndPlay(target)
}

export function prev() {
  const q = playerState.queue
  if (!playerState.currentSong || q.length === 0) return
  let target: Song
  if (playerState.mode === 'shuffle') {
    if (q.length <= 1) {
      target = q[0]
    } else {
      if (playerState.shuffleOrder.length !== q.length) buildShuffleOrder()
      const curIdx = q.findIndex((s) => sameSong(s, playerState.currentSong))
      const pos = curIdx === -1 ? -1 : playerState.shuffleOrder.indexOf(curIdx)
      if (pos === -1) {
        target = q[shufflePickIndex()]
      } else {
        target = q[(pos - 1 + playerState.shuffleOrder.length) % playerState.shuffleOrder.length]
      }
    }
  } else {
    const idx = q.findIndex((s) => sameSong(s, playerState.currentSong))
    target = idx === -1 ? q[0] : q[(idx - 1 + q.length) % q.length]
  }
  loadAndPlay(target)
}

export function setVolume(v: number) {
  playerState.volume = v
  if (audio) audio.volume = v
  persistVolume()
  markDirty()
}

export function seek(t: number) {
  if (audio) audio.currentTime = t
  playerState.currentTime = t
  markDirty()
  // 拖动进度条后必须立刻推一次进度，否则进度条会回弹到拖动前的位置
  markPosition()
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

/** 从队列移除；若移除的是当前歌曲且队列移空，则停播并复位 */
export function removeFromQueue(key: string) {
  const { removingCurrent, emptied } = queueStore.removeFromQueue(key)
  if (!removingCurrent || !emptied) return
  // 移空了：停下（续播目标已由数据层清空）
  stopAudio()
  playerState.currentSong = null
  playerState.playing = false
  playerState.currentTime = 0
  playerState.duration = 0
  playerState.lyrics = []
  markDirty()
  markPosition()
}

/** 批量移除队列；keys 为复合主键数组。若包含当前歌曲且队列移空，则停播并复位 */
export function removeManyFromQueue(keys: string[]) {
  const { removingCurrent, emptied } = queueStore.removeManyFromQueue(keys)
  if (!removingCurrent || !emptied) return
  // 移空了：停下（续播目标已由数据层清空）
  stopAudio()
  playerState.currentSong = null
  playerState.playing = false
  playerState.currentTime = 0
  playerState.duration = 0
  playerState.lyrics = []
  markDirty()
  markPosition()
}
