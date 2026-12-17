// 播放引擎（重构 P1 步骤 8）。
//
// 定位：播放控制与取源编排 —— loadAndPlay / playSong / playNext / play / pause / toggle /
// next / prev / seek / setVolume / setMode / cycleMode / stopAudio / playList / pickNext，
// 外加洗牌、自动跳歌延迟，以及「队列变空→停播、加入即播」这类需要引擎侧副作用的队列编排。
//
// 层级：引擎 → { state(读写 playerState), queueStore(队列数据), musicApi, lyric,
// analyser, playStats, persistence }。引擎不 import React、不 import 壳层，状态变更
// 统一走 markDirty() / markPosition() 桥通知壳层重建快照 / 推送进度。壳层 → 引擎。
import { keyOf, normalizeTitle, sameSong } from './types'
import type { MusicSource, PlayMode, Song, UrlFailureReason, UrlResult } from './types'
import { artistTokens, pickRescueCandidates } from './rescue'
import { markDirty, markPosition, playerState } from './state'
import { saveMode, saveQueue, saveVolume } from './persistence'
import { PLAY_MODE_CYCLE } from '../../lib/playMode'
import { fetchSongUrl, searchSongs } from '../../lib/musicApi'
import { fetchLyrics } from './lyric'
import {
  audioContextState,
  ensureAudioGraph,
  isElementWired,
  resetSpectrumSongState,
} from './analyser'
import { fxChain } from '../../lib/audio/fxChain'
import { noteProgress, pauseTrack, stopTrack, trackPlay } from '../../lib/playStats'
import { emitPlayFailure } from '../../lib/playEvents'
import * as queueStore from './queueStore'
import { schedulePrefetch } from './prefetch'
import { getCrossfade } from '../useCrossfade'

const FAILURE_TEXT: Record<UrlFailureReason, string> = {
  'preview-only': '这首只有试听片段，没有完整版',
  network: '网络异常，检查连接',
  upstream: '音源接口异常，稍后再试',
  missing: '这首歌暂时没有免费音源',
  // 与 network 分开：本地写盘失败时网络其实正常，提示「检查连接」会把人引偏。
  disk: '无法写入本地缓存，请检查磁盘空间与目录权限',
  // 上游没报错、只是没在预算内给出结果。与 network 分开：这里该做的是重试。
  timeout: '取源超时了，再点一次或换个网络试试',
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

/**
 * 「本次运行是否已提示过先出声」。
 *
 * 高品质档下每首未缓存的歌都会先用标准档起播，若每条都弹提示就成了噪音；
 * 说明一次足够，之后靠「后台落盘 → 就绪后自动切源」自然收敛。
 */
let degradedNotified = false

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

// 当前音频元素（引擎独占持有，恒等于活跃 deck）
let audio: HTMLAudioElement | null = null

// ── 常驻双 deck 池（借鉴 Mineradio 的双 deck 方案）──
//
// 为什么元素必须复用而不能每首歌 new：createMediaElementSource 一旦对某元素调用，
// 该元素的输出就被音频图接管且不可撤销。旧实现每曲 new + releaseAnalyser 断链，
// 图随曲目数反复拆建；deck 池让两个元素终身复用，音频图只建一次，
// 无缝接管时剩下的只有纯粹的 play()。
// 两个 deck 轮流充当「活跃」与「闲置预取」；事件只绑一次（bindDeckEvents），
// 处理器内部用 audio === a 做身份守卫，退居闲置后残留事件全部失效。
const decks: HTMLAudioElement[] = []
let activeDeckIdx = 0
const deckEventsBound = new WeakSet<HTMLAudioElement>()

function createDeck(): HTMLAudioElement {
  const el = new Audio()
  el.preload = 'auto'
  // dev：登记到跨代池子。HMR 换掉本模块后，新实例靠这份登记才能停掉这一代
  // 仍在播放的元素（否则它们不在任何模块闭包里，永远停不下来）。见文件末尾。
  devRegisterDeck(el)
  return el
}

/** 闲置 deck（池满时才有）；未满由 acquireDeckFor 新建 */
function idleDeck(): HTMLAudioElement | null {
  if (decks.length < 2) return null
  return decks[1 - activeDeckIdx] ?? null
}

/** 把闲置 deck（或新建的第一个）立为活跃 deck 并挂上音源 */
function acquireDeckFor(url: string): HTMLAudioElement {
  let el = idleDeck()
  if (!el) {
    el = createDeck()
    decks.push(el)
  }
  if (!deckEventsBound.has(el)) {
    bindDeckEvents(el)
    deckEventsBound.add(el)
  }
  activeDeckIdx = decks.indexOf(el)
  el.volume = playerState.volume
  el.src = url
  audio = el
  return el
}

/**
 * 给 deck 绑定播放生命周期事件。每个 deck 只绑一次（池内元素终身复用），
 * 处理器一律以 audio === a 做身份守卫：deck 退居闲置后，残留事件不再写状态。
 * 因此处理器一律读 playerState.currentSong 取当前身份，绝不闭包捕获旧曲目。
 */
function bindDeckEvents(a: HTMLAudioElement): void {
  // 节流 timeupdate 的高频发送状态（每 deck 一份）
  let lastEmit = 0

  // 音源加载失败（403 / VIP 限制 / CDN 掉线 / 音频损坏）时自动切下一首。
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

  // 节流 timeupdate：原生每秒触发 4~60 次不等，节流到 250ms 一次。
  // 高频 tick 只走 position 独立通道（不打扰全量快照订阅方），低频状态变化仍走 markDirty()
  a.addEventListener('timeupdate', () => {
    // 元素已被换歌/停播替换时，其残余事件不应再写状态（进度会串到新歌上）
    if (audio !== a) return
    playerState.currentTime = a.currentTime
    // 收听统计的进度上报：有效播放门槛（一半时长或 4 分钟，先到者）必须靠**音频时钟**
    // 判定 —— 用墙钟算的话，缓冲卡住、窗口挂起、拖进度条都会被当成「在听」。
    // 放在身份守卫之后：旧 deck 的残余事件不能把进度记到新歌的活跃段上。
    if (playerState.currentSong) noteProgress(keyOf(playerState.currentSong), a.currentTime)
    // 无缝续播的解码预取窗口检查（幂等：未到点/目标未变时直接返回）
    maybeStartGaplessPrefetch(a)
    // 歌曲间淡入淡出：进入结尾窗口后开始压音量（幂等；用户开启后才生效）
    maybeStartCrossfadeOut(a)
    const now = performance.now()
    if (now - lastEmit >= 250) {
      lastEmit = now
      markPosition()
    }
  })

  a.addEventListener('ended', () => {
    if (audio !== a) return
    // 本曲已播完：预淡出标记作废，下一首要从「未淡出」重新判定
    resetCrossfadeOut()
    const postponed = playerState.pendingNext
    playerState.pendingNext = null
    const randomize = playerState.pendingRandom
    playerState.pendingRandom = false
    // 做了一个删除当前曲的续播约定：即使单曲循环也播完续播，不卡在已删曲上
    if (!postponed && !randomize && playerState.mode === 'loop' && audio) {
      // 单曲循环重播：本次从头重新播放算又一次播放，计入统计（force 重计次）
      audio.currentTime = 0
      // 与其它起播点共用同一条不变量（重播也是「起播」）
      silenceOtherDecks(audio)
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
    if (target) {
      // 无缝接管：预取 deck 已解码就绪且目标一致 → 零间隙接上；否则立即装载。
      // 自然播完不再吃 2.6s 延迟——那个延迟是给「有源却立即报错」的连跳保护
      // 设计的（error 路径仍在用），正常播完只会白等。
      if (tryAdoptGaplessHandoff(target)) return
      scheduleAutoPlay(target, 0)
    } else {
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
    playerState.duration = Number.isFinite(a.duration)
      ? a.duration
      : (playerState.currentSong?.duration ?? 0)
    console.debug(
      `[dbg] loadedmetadata duration=${a.duration} fragments=${a.seekable?.length ?? 0} readyState=${a.readyState}`,
    )
    markDirty()
  })
  a.addEventListener('playing', () => {
    console.debug(`[dbg] playing 事件触发（真正出声）time=${a.currentTime}`)
  })
}

/**
 * 播放当前已装载的音频元素并落状态/统计；装载（loadAndPlay）与无缝接管共用。
 *
 * @param fadeIn 切歌淡入。手动切歌传 true（与 fadeOut 配对）；
 *               无缝接管传 false（保持零间隙，旧歌已自然播完不需要淡入）。
 */
function startPlayback(a: HTMLAudioElement, song: Song, fadeIn = false): void {
  // 起播前先兑现「同一时刻只有一首歌出声」这条不变量（见 silenceOtherDecks）。
  // 放在 play() 之前而不是 then 里：出声是 play() 当刻就发生的，
  // 等到 promise 结算再清场，中间那段时间两首歌已经在响了。
  silenceOtherDecks(a)
  a.play()
    .then(() => {
      // play() 是异步的：结算前用户可能已切歌（audio 已换/已空）。此时若继续写
      // 状态，会把「新歌」标成 playing 并把统计记到旧歌上。与 error/timeupdate
      // 等处理器保持一致，先做身份守卫。
      if (audio !== a) return
      playerState.playing = true
      playerState.error = ''
      // 切歌淡入：旧歌已淡出到 0，新歌从 0 平滑升到正常音量。
      // 无缝接管路径不做淡入——本来就是零间隙，加了反而出间隙。
      // 先掐掉还在淡出的旧 deck：出口增益是共用的，fadeIn 会把旧歌一起抬回来。
      if (fadeIn) {
        stopFadingDeck()
        const xf = getCrossfade()
        // 用户开启歌曲间淡入淡出时用其时长，否则保持原来的 0.3s 短淡入
        fxChain.fadeIn(xf > 0 ? xf : 0.3)
      }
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
      // 开播成功后静默预取后续 3 首（串行解析+下载落地本地缓存，为秒切与无缝续播供弹；
      // peekNextSongs 预测不了的场景返回空，宁可不预取也不预取错歌）
      schedulePrefetch(peekNextSongs(GAPLESS_PREFETCH_SONGS))
      markDirty()
    })
    .catch((err) => {
      // 同 then：已被替换的旧元素不应再改状态（否则会把新歌误标为暂停）
      if (audio !== a) return
      // 自动播放被浏览器拦截等场景：保持暂停态，用户可再次点击播放重试
      playerState.playing = false
      // 切歌时 outGate 已被淡出到 0，起播失败就没有 fadeIn 来抬回来。
      // 不恢复的话，用户再点播放会「进度在走、状态在播、就是没声音」。
      // 先掐掉淡出中的旧 deck 再抬增益，否则这一抬会把旧歌一起抬回满音量。
      stopFadingDeck()
      fxChain.fadeIn(0.15)
      // 同 play()：增益抬回后预淡出标记作废，交回 timeupdate 重新判定
      resetCrossfadeOut()
      console.warn('[dbg] play() 被拒/失败:', err?.name, err?.message)
      markDirty()
    })
}

// ── 无缝续播（Gapless）：预取 + deck 接管（借鉴 Mineradio）──
//
// 三层预取：
//   1. 网络预取：开播成功后静默解析+下载后续 3 首到本地缓存（resolveAudio 落地）。
//   2. 解码预取：距当前曲结尾 ≤20s 时，把「下一首」喂给闲置 deck 只 load 不 play，
//      让浏览器提前解码，并顺带把音频图建好。
//   3. 接管：自然播完时若闲置 deck 已就绪（readyState≥3 且与续播目标一致），
//      直接切 deck 指针并 play —— 零下载、零解码等待；否则立即走正常装载。
// 安全约束（与 Mineradio 一致）：只有「自然播完」这一条路径允许接管预取 deck；
// 手动切歌 / 上一首 / 下一首 / 失败跳过一律照旧走 loadAndPlay。
const GAPLESS_PREFETCH_LEAD_SECONDS = 20
// HAVE_FUTURE_DATA：低于这一档就不接管，宁可走旧的 load 流程也不要接管出一个卡顿。
const GAPLESS_READY_STATE_PLAYABLE = 3
const GAPLESS_PREFETCH_SONGS = 3

interface GaplessState {
  /** 预取目标在队列中的主键（匹配用，不受平台回退影响） */
  targetKey: string
  /** 预取目标的最终身份（可能因平台回退与队列身份不同） */
  song: Song | null
  /** 已解析出的可播放地址（桌面端为 guaq-media 本地协议） */
  url: string
  /** 承载预取的闲置 deck */
  deck: HTMLAudioElement | null
}
const gapless: GaplessState = { targetKey: '', song: null, url: '', deck: null }

/** 作废在途的预取并清空闲置 deck 的音源（绝不触碰活跃 deck） */
function releaseGaplessPrefetch(): void {
  const d = gapless.deck
  gapless.targetKey = ''
  gapless.song = null
  gapless.url = ''
  gapless.deck = null
  if (d && d !== audio) {
    d.pause()
    d.removeAttribute('src')
    d.load()
  }
}

/**
 * 「下一首」的纯预览：与真实续播共用 peekNextSongs（纯函数、无副作用、
 * 预测不了的场景返回空），预取绝不与真实续播分叉（Mineradio 同款约束）。
 */
function peekNext(): Song | null {
  return peekNextSongs(1)[0] ?? null
}

// ── 歌曲间淡入淡出：结尾前预淡出 ────────────────────────────────────
//
// 为什么必须**提前**开始：自然播完那一刻旧 deck 已经 ended，此时才淡出没有声源
// 可作用——与 fadeOutAndRelease 注释里「pause() 同步生效，斜坡没有声源」是同一个坑。
// 所以要在结尾前 N 秒就开始压音量，让它真正随时间降到 0。
//
// 三条必须兑现的边界：
//   1. 用户拖回前面 / 重播 → 必须撤销已开始的淡出并抬回增益，否则「有进度没声音」。
//   2. 单曲循环（loop）不做预淡出：播完直接重播同一首，压低最后 N 秒再突然满音量
//      重播，听感是故障而不是过渡（与 maybeStartGaplessPrefetch 的 loop 早退同口径）。
//   3. 换歌 / 停播 / 自然播完都要复位标记，否则下一首会在「以为已淡出」的状态下
//      跳过预淡出直接硬切。
let crossfadeStarted = false

function resetCrossfadeOut(): void {
  crossfadeStarted = false
}

function maybeStartCrossfadeOut(active: HTMLAudioElement): void {
  const xf = getCrossfade()
  if (xf <= 0) return
  if (audio !== active) return
  if (playerState.mode === 'loop') return
  const duration = active.duration
  const current = active.currentTime
  if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(current)) return
  const remain = duration - current
  if (remain > xf) {
    // 尚未进入淡出窗口（或用户拖回前面）：撤销已开始的淡出，抬回增益
    if (crossfadeStarted) {
      crossfadeStarted = false
      fxChain.fadeIn(0.15)
    }
    return
  }
  if (crossfadeStarted) return
  crossfadeStarted = true
  // 预淡出期间不能让高品质热切再动 outGate：它的 fadeOut/fadeIn 会把增益抬回 1，
  // 预淡出就静默失效了（最后 N 秒变回满音量）。代价只是「这一次没切到高品质」，
  // 不影响播放；而反向故障（该淡出时突然响）用户一定会归咎于播放器。
  cancelHqSwap(true)
  // 下限 0.05s：remain 趋近 0 时给一条极短斜坡，避免 linearRampToValueAtTime
  // 的终点时间早于当前音频时钟（那样调度会被拒，淡出静默失效）
  fxChain.fadeOut(Math.max(0.05, remain))
}

/**
 * 距当前曲结尾不足预取提前量时，把「下一首」解码预取到闲置 deck。
 * 由 timeupdate 驱动（媒体时钟，后台不被节流漏拍），幂等：同一目标只预取一次；
 * 目标变了（队列被增删）会自动作废旧的、重取新的。
 */
function maybeStartGaplessPrefetch(active: HTMLAudioElement): void {
  if (!window.guaq?.isDesktop) return
  if (playerState.mode === 'loop') return
  if (audio !== active) return
  const duration = active.duration
  const current = active.currentTime
  if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(current)) return
  if (duration - current > GAPLESS_PREFETCH_LEAD_SECONDS) return
  const target = peekNext()
  if (!target) return
  const targetKey = keyOf(target)
  if (gapless.targetKey === targetKey) return
  releaseGaplessPrefetch()
  const deck = idleDeck()
  if (!deck) return
  gapless.targetKey = targetKey
  gapless.song = target
  gapless.deck = deck
  void (async () => {
    // 解码前先确保地址就绪：复用取源回退逻辑（与真实切歌同一实现）。桌面端
    // 命中缓存时是毫秒级 IPC；未命中则当场下载（网络预取通常已先行完成）。
    const { result, hit } = await resolveAudioWithFallback(target)
    // await 期间目标可能已变（切歌/队列增删）：以主键复核
    if (gapless.targetKey !== targetKey) return
    if (!result.url) {
      // 静默放弃本轮预取（不清空 targetKey 会阻止重试，故走 release 复位）
      releaseGaplessPrefetch()
      return
    }
    if (hit) gapless.song = hit
    if (gapless.targetKey !== targetKey || !gapless.deck) return
    // 只 load 不 play：提前解码，随时可以放弃。顺带把音频图建好（幂等），
    // 接管时就剩纯粹的 play()。
    const deckEl = gapless.deck
    deckEl.volume = playerState.volume
    deckEl.src = result.url
    deckEl.load()
    gapless.url = result.url
    void ensureAudioGraph(deckEl)
  })()
}

/**
 * 自然播完时的零间隙接管：预取 deck 已解码就绪且目标一致时，直接切 deck 开播。
 * 返回 false 表示条件不满足，调用方走原有的装载流程。
 */
function tryAdoptGaplessHandoff(target: Song): boolean {
  cancelHqSwap(false)
  if (!gapless.deck || !gapless.song || !gapless.url || !gapless.targetKey) return false
  if (keyOf(target) !== gapless.targetKey) return false
  const deck = gapless.deck
  // 低于 HAVE_FUTURE_DATA 宁可走装载流程，也不接管出一个卡顿
  if (deck.readyState < GAPLESS_READY_STATE_PLAYABLE) return false
  // 建图条件与 loadAndPlay 一致：应当建图（桌面/同源）却还没建好 → 回退装载流程
  let sameOrigin: boolean
  try {
    sameOrigin = new URL(gapless.url, location.href).origin === location.origin
  } catch {
    sameOrigin = false
  }
  if ((window.guaq?.isDesktop || sameOrigin) && !isElementWired(deck)) return false
  const song = gapless.song
  const targetKey = gapless.targetKey
  // 消费预取记录（deck 即将上场，不清它的音源）
  gapless.deck = null
  gapless.song = null
  gapless.url = ''
  gapless.targetKey = ''
  const old = audio
  // 新一轮装载：作废在途取源；结算上一段的收听统计
  const seq = ++playerState.loadSeq
  playerState.pendingNext = null
  playerState.pendingRandom = false
  stopTrack()
  resetTriedNoSource()
  playerState.notice = ''
  // 预取命中非首选平台时，队列身份要与 loadAndPlay 的回退替换保持一致
  if (!playerState.queue.some((q) => sameSong(q, song))) {
    playerState.queue = playerState.queue.map((q) => (keyOf(q) === targetKey ? song : q))
    persistQueue()
  }
  playerState.currentSong = song
  playerState.playing = false
  playerState.currentTime = 0
  playerState.duration = song.duration ?? 0
  playerState.lyrics = []
  playerState.error = ''
  playerState.loadingUrlId = null
  resetSpectrumSongState()
  markDirty()
  markPosition()
  // 换 deck：旧 deck 已自然播完，清场后留作下一轮的闲置预取 deck。
  // activeDeckIdx 必须同步：它决定 idleDeck() 返回谁——不同步的话下一轮预取
  // 会把正在出声的这个 deck 当成闲置元素，直接覆盖它的音源（播放中断）。
  audio = deck
  activeDeckIdx = decks.indexOf(deck)
  if (old && old !== deck) {
    old.pause()
    old.removeAttribute('src')
    old.load()
  }
  // 歌词并行补拉（装载路径里歌词本来就是并行取的，这里不阻塞出声）
  void fetchLyrics(song.id, song.source ?? 'netease').then((l) => {
    if (seq !== playerState.loadSeq) return
    playerState.lyrics = l
    markDirty()
  })
  // 无缝接管默认零间隙（fadeIn=false）；用户开启「歌曲间淡入淡出」时才淡入——
  // 此时结尾前预淡出已经把 outGate 压到 0，不抬回来新歌就没声音。
  startPlayback(deck, song, getCrossfade() > 0)
  return true
}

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
 * deck 池模型下不再释放频谱节点：元素只是被清空音源退回闲置，其 source 节点
 * 常驻音频图（不出声），下一轮复用时无需重建。
 */
function disposeAudio() {
  const a = audio
  // 先摘掉引擎引用：无论浏览器同步还是异步派发事件，后续处理器都会被
  // `audio !== a` 守卫挡下，不会误触发自动跳歌。
  audio = null
  if (a) hardStopDeck(a)
}

/** 真正让元素停声并回到「无源」态（disposeAudio / 淡出收尾 / 掐掉旧 deck 共用） */
function hardStopDeck(a: HTMLAudioElement): void {
  a.pause()
  a.removeAttribute('src')
  a.load()
}

// ── 切歌淡出：先淡、后停 ──
//
// 为什么不能 fadeOut() 紧跟 disposeAudio()（旧写法）：disposeAudio 里的 pause()
// 是**同步**生效的，元素一停，outGate 上那条 200ms 斜坡就没有声源可作用了 ——
// 用户听到的仍是硬切，淡出等于没写。所以把两件事拆开：
//   「摘引用」立刻做（淡出期间旧歌的 ended/error 不能改状态、不能触发自动跳歌），
//   「停止出声」延迟到淡出结束再做。
//
// 两个必须的守卫（都是池化 deck 带来的）：
//   1. 延时回调里若 audio === a，说明这个元素已被下一首复用（池里只有两个），
//      绝不能 pause —— 否则会把刚起播的新歌掐断。
//   2. 新歌真正起播时要先掐掉还在淡出的旧 deck：outGate 是全局**共用**的出口增益，
//      fadeIn 会把旧歌一起抬回满音量，两首歌同时响。
const FADE_OUT_MS = 200
/** 正在淡出的 deck（延迟停止期间占位，新歌起播时据此提前掐断） */
let fadingDeck: HTMLAudioElement | null = null
let fadeDisposeTimer: ReturnType<typeof setTimeout> | null = null

function cancelFadeDispose(): void {
  if (fadeDisposeTimer) {
    clearTimeout(fadeDisposeTimer)
    fadeDisposeTimer = null
  }
  fadingDeck = null
}

/** 立刻停掉还在淡出的旧 deck */
function stopFadingDeck(): void {
  const a = fadingDeck
  cancelFadeDispose()
  if (a && audio !== a) hardStopDeck(a)
}

/**
 * 「同一时刻只有一首歌出声」的最后一道防线。
 *
 * 双 deck 池最危险的失效不是抛错，而是**漏停**：旧元素继续播放，但它已经不在
 * `audio` 上，任何「只停当前 audio」的代码都命中不到它，用户按暂停/切歌也没用，
 * 听感就是「几首歌一起放」。这类问题在静态阅读里极易漏掉（每个分支看起来都对），
 * 所以这里用不变量兜底：起播前遍历整个池子，凡是既不是本次要播的 deck、
 * 也不在淡出中的元素，只要还在出声就立刻停掉。
 *
 * 例外只有 fadingDeck：它需要继续响满 200ms 把淡出做完（那是设计内的重叠）。
 */
function silenceOtherDecks(keep: HTMLAudioElement): void {
  for (const d of decks) {
    if (d === keep || d === fadingDeck) continue
    if (d.paused) continue
    console.warn(`[dbg] 检测到非活跃 deck 仍在出声，已强制停止（叠加播放拦截）src=${d.src || '-'}`)
    hardStopDeck(d)
  }
}

/**
 * 切歌时释放当前 deck：有音频图就「淡出后停」，没有就立刻停。
 *
 * 无音频图的场景（Web 端跨域直链，元素没进图）没有 outGate 可淡，
 * 此时不要空等 200ms —— 那 200ms 里旧歌还在响，反而更像 bug。
 *
 * 判据必须是「**这个元素**是否真的接在图上」（isElementWired），不能只看
 * fxChain.isBuilt：链条建好 ≠ 每个 deck 都接线成功。首次播放时 AudioContext
 * 可能还是 suspended，ensureAudioGraph 会提前返回（元素保持原生输出），
 * 之后 isBuilt 已为 true 但该元素从未接线 —— 这时 fxChain.fadeOut 对它
 * 完全无效，延迟 200ms 只会让它**满音量**继续响，与下一首叠在一起。
 */
function fadeOutAndRelease(seconds: number): void {
  const a = audio
  // 先摘引用：淡出这 200ms 内旧歌的事件不应再写状态
  audio = null
  // 防御：上一轮淡出若还没收尾（正常不会发生），先掐掉，别让它变成孤儿元素
  stopFadingDeck()
  if (!a) return
  if (!fxChain.isBuilt || !isElementWired(a)) {
    hardStopDeck(a)
    return
  }
  fxChain.fadeOut(seconds)
  fadingDeck = a
  fadeDisposeTimer = setTimeout(
    () => {
      fadeDisposeTimer = null
      fadingDeck = null
      // 已被下一首复用（见守卫 1）
      if (audio === a) return
      hardStopDeck(a)
    },
    seconds * 1000 + 20,
  )
}

// ── 高品质热切：标准档起播后，目标档后台就绪时同曲、同进度换源 ──
//
// 背景：高品质档为了「先出声」会先用标准档返回（audioResolve 里并行竞速），
// 目标档随后在后台落盘。此前落盘完成没有任何通知，用户第一次听整首都是标准音质。
// 现在主进程发 audio:hq-ready，引擎用闲置 deck 预载同一首的高品质文件，
// 在旧 deck 的同一进度上切换。
//
// 为什么不能两路同时出声：两个 MediaElementSource 都接在同一条 fxChain 上，
// 没有 per-deck 增益，无法做真正的交叉淡化。因此只能「共用 outGate 短淡出 →
// 旧 deck pause → 新 deck 同进度 play → 淡入」；淡出窗口内不会有两路叠加。
//
// 四个必须的守卫：
//   1. 身份：id + source 必须与当前曲完全一致；同 id 跨平台是不同歌。
//   2. 进度：切源时读旧 deck 的**实时** currentTime，不能用可能滞后 250ms 的 state。
//   3. 结尾：剩余 ≤5s 不切，避免刚切完就播完，反而多一次断点。
//   4. 世代：切歌 / 清队列 / 取消加载 / 自动续播都会 cancel，异步等待回来后
//      用 generation 拒绝过期结果，绝不能把新歌的 deck 抢走。
const HQ_SWAP_FADE_MS = 80
const HQ_SWAP_MIN_REMAIN_SECONDS = 5
const HQ_SWAP_READY_TIMEOUT_MS = 8000

let hqSwapInFlight = false
/** 每次 cancel 自增；异步准备完成后据此判断本轮是否已过期 */
let hqSwapGeneration = 0
/** 正在预载、尚未上场的热切 deck（cancel 时据此清场） */
let hqSwapDeck: HTMLAudioElement | null = null
/** outGate 是否已被本轮热切淡到 0（异常退出时需要抬回来） */
let hqSwapFadeActive = false

/**
 * 作废在途热切。
 * @param restoreGain 仅用户暂停等「还要继续用当前 deck」的场景传 true；
 *                   切歌/停播传 false，让紧接着的 fadeOutAndRelease 从 0 继续。
 */
function cancelHqSwap(restoreGain = false): void {
  hqSwapGeneration++
  hqSwapInFlight = false
  const deck = hqSwapDeck
  hqSwapDeck = null
  if (hqSwapFadeActive) {
    hqSwapFadeActive = false
    if (restoreGain) fxChain.fadeIn(0.12)
  }
  if (deck && deck !== audio) hardStopDeck(deck)
}

/** 等待预载 deck 可播；超时/加载失败都放弃，不影响当前标准档播放 */
function waitForHqDeckReady(deck: HTMLAudioElement): Promise<boolean> {
  if (deck.readyState >= GAPLESS_READY_STATE_PLAYABLE) return Promise.resolve(true)
  return new Promise((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      deck.removeEventListener('canplay', onReady)
      deck.removeEventListener('error', onError)
      resolve(ok)
    }
    const onReady = () => finish(true)
    const onError = () => finish(false)
    deck.addEventListener('canplay', onReady)
    deck.addEventListener('error', onError)
    timer = setTimeout(() => finish(false), HQ_SWAP_READY_TIMEOUT_MS)
    // 事件可能在 addEventListener 之前就已派发（本地文件极快）
    if (deck.readyState >= GAPLESS_READY_STATE_PLAYABLE) finish(true)
  })
}

/** 热切异步等待期间的统一有效性检查：本轮没被取消、当前仍是同一首、旧 deck 还在场上 */
function hqSwapStillApplies(gen: number, oldDeck: HTMLAudioElement, song: Song): boolean {
  return gen === hqSwapGeneration && audio === oldDeck && sameSong(playerState.currentSong, song)
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 旧 deck 的实时进度 / 时长；metadata 未就绪时回退到状态值 */
function liveDeckTime(deck: HTMLAudioElement): number {
  return Number.isFinite(deck.currentTime) ? deck.currentTime : playerState.currentTime
}

function liveDeckDuration(deck: HTMLAudioElement, song: Song): number {
  if (Number.isFinite(deck.duration) && deck.duration > 0) return deck.duration
  if (Number.isFinite(playerState.duration) && playerState.duration > 0) return playerState.duration
  return song.duration ?? 0
}

async function runHqSwap(
  gen: number,
  oldDeck: HTMLAudioElement,
  song: Song,
  payload: { quality: 'high' | 'lossless'; url: string },
): Promise<void> {
  let faded = false
  try {
    // 预取 deck 可能正占着闲置位；热切优先，放弃这一轮下一首预取（之后 timeupdate 会重排）
    if (fadingDeck) stopFadingDeck()
    releaseGaplessPrefetch()
    const picked = idleDeck()
    const deck = picked ?? createDeck()
    if (!picked) decks.push(deck)
    // 用 const 收窄：后面的 await / Promise 回调里不能再把可变的 deck 当成非空
    const nextDeck = deck
    if (!deckEventsBound.has(nextDeck)) {
      bindDeckEvents(nextDeck)
      deckEventsBound.add(nextDeck)
    }
    hqSwapDeck = nextDeck
    nextDeck.volume = playerState.volume
    nextDeck.src = payload.url
    nextDeck.load()

    const ready = await waitForHqDeckReady(nextDeck)
    if (!ready || !hqSwapStillApplies(gen, oldDeck, song)) return
    // 等待预载可能花了几秒：重新按**当下**的实时进度判断结尾，不能沿用发起时的值
    const duration = liveDeckDuration(oldDeck, song)
    if (duration > 0 && liveDeckTime(oldDeck) >= duration - HQ_SWAP_MIN_REMAIN_SECONDS) return
    if (oldDeck.ended || oldDeck.error) return

    // 桌面端本地文件必须接进音频图；接线失败时 deck 走原生输出，此时不能共用 outGate 淡出
    await ensureAudioGraph(nextDeck)
    if (!hqSwapStillApplies(gen, oldDeck, song)) return

    const canFade = fxChain.isBuilt && isElementWired(oldDeck) && isElementWired(nextDeck)
    const playingNow = !oldDeck.paused
    if (playingNow && canFade) {
      fxChain.fadeOut(HQ_SWAP_FADE_MS / 1000)
      hqSwapFadeActive = true
      faded = true
      await waitMs(HQ_SWAP_FADE_MS + 15)
      if (!hqSwapStillApplies(gen, oldDeck, song) || oldDeck.ended) {
        // 只有在本次淡出仍有效时才抬增益。若期间已切歌/清队列，cancelHqSwap 已把
        // hqSwapFadeActive 置 false，此时不能抬——否则会把已被淡到 0 的旧歌重新抬响。
        if (hqSwapFadeActive) {
          fxChain.fadeIn(0.12)
          hqSwapFadeActive = false
        }
        faded = false
        return
      }
      // 淡出期间用户按了暂停：先抬回增益，再按暂停态换源，绝不自动恢复播放
      if (oldDeck.paused) {
        fxChain.fadeIn(0.12)
        hqSwapFadeActive = false
        faded = false
      }
    }

    const swapTime = liveDeckTime(oldDeck)
    const wasPlaying = !oldDeck.paused
    const oldIdx = activeDeckIdx
    oldDeck.pause()
    nextDeck.currentTime = swapTime
    // 交接指针：从现在起 timeupdate/seek/play/pause 都命中新 deck
    audio = nextDeck
    activeDeckIdx = decks.indexOf(nextDeck)
    hqSwapDeck = null
    hqSwapFadeActive = false
    silenceOtherDecks(nextDeck)

    if (!wasPlaying) {
      // 暂停态换源：不自动恢复播放；用户按下播放时直接用高品质文件续上
      hardStopDeck(oldDeck)
      playerState.playing = false
      markPosition()
      return
    }

    playerState.currentTime = swapTime
    markPosition()
    const playPromise = nextDeck.play()
    playPromise
      .then(() => {
        if (audio !== nextDeck) return
        hardStopDeck(oldDeck)
        if (nextDeck.paused) {
          // play() 结算前用户按了暂停：保持暂停，不把状态改回 playing
          playerState.playing = false
          if (faded) fxChain.fadeIn(0.12)
          markDirty()
          return
        }
        playerState.playing = true
        playerState.error = ''
        if (faded) fxChain.fadeIn(HQ_SWAP_FADE_MS / 1000)
        console.debug(`[dbg] 高品质热切完成 time=${nextDeck.currentTime.toFixed(2)}`)
        markDirty()
      })
      .catch((err) => {
        if (audio !== nextDeck) return
        // 新 deck 起播失败：恢复旧 deck 与旧指针，尽量让用户继续听到标准档
        hardStopDeck(nextDeck)
        audio = oldDeck
        activeDeckIdx = oldIdx
        oldDeck.currentTime = swapTime
        const stillWantPlay = playerState.playing && wasPlaying
        if (!stillWantPlay) {
          playerState.playing = false
          if (faded) fxChain.fadeIn(0.12)
          markDirty()
          return
        }
        oldDeck
          .play()
          .then(() => {
            if (audio !== oldDeck) return
            playerState.playing = !oldDeck.paused
            if (faded) fxChain.fadeIn(0.1)
            markDirty()
          })
          .catch(() => {
            if (audio !== oldDeck) return
            playerState.playing = false
            if (faded) fxChain.fadeIn(0.1)
            markDirty()
          })
        console.warn('[dbg] 高品质热切失败，已回退标准档:', err?.name, err?.message)
      })
  } catch (err) {
    console.warn('[dbg] 高品质热切异常，保持当前音源:', err)
  } finally {
    if (gen === hqSwapGeneration) {
      hqSwapInFlight = false
      const pending = hqSwapDeck
      hqSwapDeck = null
      if (pending && pending !== audio) hardStopDeck(pending)
      if (hqSwapFadeActive) {
        hqSwapFadeActive = false
        fxChain.fadeIn(0.12)
      }
    }
  }
}

/**
 * 主进程「高品质已落盘」事件入口。
 * 不阻止事件冒泡、不抛异常：任何不匹配都静默忽略，当前标准档继续播。
 */
function handleHqReady(payload: {
  id: string
  source: string
  quality: 'high' | 'lossless'
  url: string
}): void {
  if (hqSwapInFlight || !payload?.url) return
  const song = playerState.currentSong
  if (!song || !audio || playerState.loadingUrlId !== null) return
  if (playerState.error) return
  // 身份必须双重匹配：不同平台可能复用同一个数字 id，只比 id 会切错歌
  if (String(song.id) !== payload.id) return
  if ((song.source ?? 'netease') !== payload.source) return
  const duration = liveDeckDuration(audio, song)
  if (duration > 0 && liveDeckTime(audio) >= duration - HQ_SWAP_MIN_REMAIN_SECONDS) return
  hqSwapInFlight = true
  const gen = ++hqSwapGeneration
  void runHqSwap(gen, audio, song, payload)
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

/**
 * 延迟调度自动续播。
 * @param song 续播目标
 * @param delayMs 延迟毫秒。默认 2.6s 是为「无源/失败跳歌」留的缓冲；自然播完且
 *                下一首已预取就绪时传 0（守卫逻辑原样保留，只是不等了）。
 */
function scheduleAutoPlay(song: Song, delayMs: number = AUTO_FALLBACK_DELAY_MS) {
  cancelHqSwap(false)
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
  }, delayMs)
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
  if (idx === -1) {
    // 幽灵态（当前曲已被移出队列）：顺序播放没有「下一首」，停在这里；
    // 列表循环/单曲循环仍从队首接上，避免删歌之后彻底静音。
    return playerState.mode === 'order' ? null : q[0]
  }
  // 顺序播放（order）到最后一首就结束：**不绕回队首**。
  // 回卷由列表循环（repeat）承担 —— 这是两档分开的唯一点，写错就等于两档没区别。
  if (playerState.mode === 'order' && idx === q.length - 1) return null
  return q[(idx + 1) % q.length]
}

/**
 * 纯函数预览「接下来会播的 n 首」（供预取用），**绝无副作用**：
 * 不压随机历史栈（那是 noteShuffleForward 的事）、不改洗牌序。
 * 原则（借鉴 Mineradio）：预取与真实续播必须共用同一套判定，预测不了的场景
 * 宁可返回空也不瞎猜——预取的不是接下来播的那首就白下了。
 * - 单曲循环：下一首就是自己，无需预取，返回 []。
 * - 随机模式：只有「洗牌序与队列同步且当前曲之后还有歌」才能确定性预测；
 *   序列过期（order.length ≠ q.length）或轮末重洗（shufflePickIndex 会
 *   buildShuffleOrder）都预判不了，返回 []。
 * - 顺序模式：顺序播放（order）到队尾就停，不预取「绕回队首」的歌；
 *   列表循环（repeat）才按循环队列往后数。两者去重且跳过当前曲。
 */
export function peekNextSongs(count: number): Song[] {
  const q = playerState.queue
  if (!playerState.currentSong || q.length === 0 || count <= 0) return []
  const out: Song[] = []
  const push = (idx: number) => {
    const s = q[idx]
    if (s && !sameSong(s, playerState.currentSong) && !out.some((x) => sameSong(x, s))) out.push(s)
  }
  if (playerState.mode === 'loop') return out
  if (playerState.mode === 'shuffle') {
    const order = playerState.shuffleOrder
    if (order.length !== q.length) return out
    const curIdx = q.findIndex((s) => sameSong(s, playerState.currentSong))
    const pos = curIdx === -1 ? -1 : order.indexOf(curIdx)
    if (pos === -1) return out
    for (let k = pos + 1; k < order.length && out.length < count; k++) push(order[k])
    return out
  }
  const curIdx = q.findIndex((s) => sameSong(s, playerState.currentSong))
  if (curIdx === -1) {
    // 幽灵态（当前曲已移出队列）：顺序播放与 pickNext 保持一致 —— 没有下一首，
    // 预取只会白下；其余模式从队首接上
    if (playerState.mode === 'order') return out
    // 与 next() 的回退一致：找不到当前曲时下一首是队首
    for (let k = 0; k < q.length && out.length < count; k++) push(k)
    return out
  }
  // 顺序播放不绕回队首：队尾之后没有「下一首」，多预取只会白下（还可能是错歌）
  const wraps = playerState.mode !== 'order'
  for (let k = 1; k <= q.length && out.length < count; k++) {
    if (!wraps && curIdx + k >= q.length) break
    push((curIdx + k) % q.length)
  }
  return out
}

/**
 * 取当前曲「之后」的第一首尚未试过的歌（自动跳歌用）。**到队尾就停，不绕回队首。**
 *
 * 为什么不再绕回：原先用 pickNext() + 回卷，用户连点 5 首、最后一首取源失败时，
 * 「下一首」会绕回队列第 1 项 —— 也就是他最早点的那首，于是出现
 * 「我最后点的是这首，响起来的却是十五秒前那首」。这在顺序播放里逻辑自洽，
 * 但对用户是纯粹的自作主张：他并没有要求回到开头。
 * 改成只向后找：队尾失败就停在原地并给出原因（由调用方设置 error），
 * 要不要从头再听由用户决定。
 *
 * 随机模式的「之后」以 shuffleOrder 为准（那才是用户感知的播放顺序）；
 * 洗牌序与队列不同步时退回队列顺序，宁可保守也不乱跳。
 */
function pickUntriedAfter(): Song | null {
  const q = playerState.queue
  if (q.length === 0) return null
  const curIdx = q.findIndex((s) => sameSong(s, playerState.currentSong))

  if (playerState.mode === 'shuffle' && curIdx !== -1) {
    const order = playerState.shuffleOrder
    const pos = order.length === q.length ? order.indexOf(curIdx) : -1
    if (pos !== -1) {
      for (let k = pos + 1; k < order.length; k++) {
        const cand = q[order[k]]
        if (cand && !triedNoSource.has(keyOf(cand))) return cand
      }
      return null
    }
  }

  for (let k = curIdx === -1 ? 0 : curIdx + 1; k < q.length; k++) {
    const cand = q[k]
    if (cand && !triedNoSource.has(keyOf(cand))) return cand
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
 * 主动播放**单曲**（搜索结果 / 日推 / 榜单 / 收藏 / 统计行上的「播放」）。
 *
 * 队列重置为这一首 —— 与网易云、酷狗一致：点单曲 = 新建一个只有它的播放队列，
 * 不会把上一张列表的歌拖在「下一首」里。要保留现有队列请用 addToQueue / playNext；
 * 队列内点歌（Sidebar）与失败重试走 loadAndPlay(song, undefined, true)，不重置队列。
 */
export function playSong(song: Song) {
  loadAndPlay(song, [song], true)
}

// ── 取源预算 ──
//
// 为什么必须有：一次取源要串起「多条 lane 并行取直链 → 逐条 HEAD 体检 → 失败后再
// 同名重搜／跨平台救援」。实测版权受限曲走完主链要 14.2s，只换来一句「只有试听片段」；
// 再叠加救援就 20 秒以上。让用户对着转圈等 20 秒才知道播不了，比直接失败更糟。
//
// 四档预算，分开设是因为各阶段「慢」的性质不同：
//   ① 单平台主链 —— 浏览器端 10s。**这个值必须按实测分布定，不能按直觉**：
//      热歌榜前 12 首实测 中位数 2490ms、p90 5608ms、最大 9069ms，且这些「慢」的歌
//      全都**成功**（via=netease-alt / gdstudio，服务端的同名重搜与中继本来就慢）。
//      曾经设 4s（想着「正常歌 0.3s，4 秒还没结果就是没戏」），结果把 42% 的歌截断、
//      逼它们走救援，用户体感从「5 秒出声」变成「12 秒超时」——比不修还糟。
//      桌面端**不设**上限：那段时间可能在下载整首音频（13MB），掐掉等于把能播的判死。
//   ② 单平台搜索 —— 6s。酷狗正常 0.3s，腾讯冷启动实测可达 2.9s。
//   ③ 单候选取源 —— 8s。实测这条要 6.3s（上游取链 + 音频体积），给足但不能无限。
//   ④ 整条链 —— 浏览器端 16s = 主链 10s + 救援 6s 的余量。超时如实回报 `timeout`。
//      桌面端 45s（含下载，是硬成本）。
const PRIMARY_BUDGET_MS = 10000
const PRIMARY_BUDGET_DESKTOP_MS = 0
const RESCUE_SEARCH_BUDGET_MS = 6000
const RESCUE_RESOLVE_BUDGET_MS = 8000
const TOTAL_BUDGET_MS = 16000
const TOTAL_BUDGET_DESKTOP_MS = 45000
/** 主链跑到这里还没结果就并发发起救援搜索：与主链剩余时间重叠，等于免费 */
const RESCUE_PREWARM_MS = 1200

function isDesktopShell(): boolean {
  return typeof window !== 'undefined' && !!window.guaq?.isDesktop
}

/**
 * 给 promise 加墙钟上限，超时取 fallback。
 *
 * 原 promise **不会**被取消（IPC 与 fetch 都无法从这一侧掐断），它的结果直接丢弃。
 * 这是刻意取舍：宁可漏掉一个「迟到但成功」的结果，也不让用户对着转圈等 20 秒。
 * ms <= 0 表示不设上限（桌面端主链走这条路，靠总预算兜底）。
 */
function withBudget<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  const safe = p.catch(() => fallback)
  if (ms <= 0) return safe
  return new Promise<T>((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms)
    void safe.then((v) => {
      clearTimeout(timer)
      resolve(v)
    })
  })
}

function searchRescuePool(source: MusicSource, keyword: string, budgetMs: number): Promise<Song[]> {
  return withBudget(searchSongs(keyword, source), budgetMs, [] as Song[])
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

  const desktop = isDesktopShell()
  const primaryBudget = desktop ? PRIMARY_BUDGET_DESKTOP_MS : PRIMARY_BUDGET_MS
  const deadline = Date.now() + (desktop ? TOTAL_BUDGET_DESKTOP_MS : TOTAL_BUDGET_MS)
  const remaining = () => deadline - Date.now()

  // 救援顺序与关键词先算好（纯字符串，零成本）：到 RESCUE_PREWARM_MS 还没结果就
  // 真的去搜第一个平台——此时主链往往还要再跑好几秒，搜索能在后台悄悄完成。
  // 平台取自「候选里没试过的那些」：搜索页合并过的歌若三个平台都已试过，救援无事可做，
  // 不该再搜一轮（primary 天然在 tried 里，所以它也被排除）。
  // 桌面端不预热：那条主链慢的时候多半是在下音频（成功概率高），预热基本白费。
  const tried = new Set(candidates.map((c) => c.source))
  const rescueOrder = RESCUE_SOURCES.filter((s) => !tried.has(s))
  const bare = normalizeTitle(song.name)
  const lead = artistTokens(song.artists)[0] ?? ''
  const keyword = bare ? `${bare} ${lead}`.trim() : ''
  let prewarm: Promise<Song[]> | null = null
  const prewarmTimer =
    keyword && !desktop && rescueOrder.length > 0
      ? setTimeout(() => {
          prewarm = searchRescuePool(rescueOrder[0], keyword, RESCUE_SEARCH_BUDGET_MS)
        }, RESCUE_PREWARM_MS)
      : null

  try {
    let last: UrlResult = { url: null, reason: 'missing' }
    // 只有「软失败」值得跨平台重找：版权只给试听、该平台确实没有这首、主链超时。
    // network / upstream 多半是当下网络或上游抖动，换平台既救不回来又白等一轮。
    let softFail = false
    let timedOut = false
    for (const c of candidates) {
      if (remaining() <= 0) {
        timedOut = true
        break
      }
      // 桌面端的预算不截断（那段时间可能在下载），但仍受总预算约束
      const budget = primaryBudget > 0 ? Math.min(primaryBudget, remaining()) : remaining()
      const probe: Song = { ...song, id: c.id, source: c.source }
      const r = await withBudget(fetchSongUrl(probe), budget, null)
      if (!r) {
        // 超时：原请求仍在跑，结果直接丢弃。按软失败处理，把剩下的时间让给救援。
        softFail = true
        timedOut = true
        last = { url: null, reason: 'timeout' }
        continue
      }
      if (r.url) {
        // 命中非首选平台时一并回传该来源身份，供调用方在校验通过后同步 currentSong
        return { result: r, hit: c.source !== primary ? probe : undefined }
      }
      if (r.reason === 'preview-only' || r.reason === 'missing') softFail = true
      last = r
    }

    if (softFail && keyword && rescueOrder.length > 0 && remaining() > 0) {
      // candidates 只在「搜索页三平台合并」里才有；日推/榜单/收藏/队列（尤其旧版本
      // 存下的）进来的 Song 是单一身份，换平台这一步没有人替它做，只能在这里补。
      const rescued = await rescueCrossPlatform(song, {
        keyword,
        rescueOrder,
        prewarm: () => prewarm,
        remaining,
      }).catch(() => null)
      if (rescued) return rescued
    }
    // 救援也没救回来：主链是超时的话如实说超时，别报成「没有免费音源」——
    // 两者用户该做的事完全不同（重试 vs 换歌）。
    if (timedOut && !last.url) return { result: { url: null, reason: 'timeout' } }
    return { result: last }
  } finally {
    if (prewarmTimer) clearTimeout(prewarmTimer)
  }
}

// ── 跨平台同名救援 ──
//
// 为什么必须有这一层：上面那个循环只在 `song.sources` 里换平台，而 sources 仅由
// `SearchPage.dedupeSongs` 填充。从日推/榜单/收藏/队列进来的 Song 只有一个身份，
// 一旦该平台只给试听片段就直接播不出来。实测「我好想你 (苏打绿版)」
// （netease 2652647276）正是这一类：网易侧 403 preview-only，而酷狗/腾讯有同曲
// 完整版（13,170,285B / 320k，`isPreviewSize` 判为非片段）。
//
// 触发面刻意收得很窄（见调用处的 softFail），代价也明确：救援要搜 1~2 个平台 +
// 最多三次取源。所以它必须有预算（见上面的取源预算段），否则「能播」会变成
// 「等 20 秒才播」——那还不如直接失败。
//
// 平台顺序必须把 netease 放最前：`rescueOrder = RESCUE_SOURCES.filter(!tried)`，
// 而 netease 是默认主平台、天然在 `tried` 里，所以对「网易云为主平台」的常见曲目
// 它会被过滤掉、顺序仍是「酷狗 → 腾讯」不变。只有当主平台是腾讯/酷狗（版权受限曲
// 常只在它们搜索结果里露脸、网易云搜索不返回原唱）时，netease 才会进入救援——
// 这时它必须排在酷狗/腾讯之前，因为后两者对同一首 VIP 曲同样是 VIP（搜到也取不到源），
// 而网易云链里挂着 gdstudio 这条「唯一能给版权受限曲完整音频」的通道。若把 netease
// 放最后，`rescueCrossPlatform` 会在「酷狗命中候选」后提前 break，netease 根本轮不到。
const RESCUE_SOURCES: MusicSource[] = ['netease', 'kugou', 'tencent']
/** 每个平台最多实际取几条直链（每取一条都是一次完整的取源往返） */
const RESCUE_MAX_TRIES = 3

interface RescueContext {
  /** 「裸曲名 + 首位歌手」，见调用处 */
  keyword: string
  /** 待尝试的平台顺序（已排除首选平台；第一个就是预热目标） */
  rescueOrder: MusicSource[]
  /** 预热中的候选池；未发起或已过期时返回 null */
  prewarm: () => Promise<Song[]> | null
  /** 距离总预算截止还剩多少毫秒 */
  remaining: () => number
}

/**
 * 按「歌名 + 首位歌手」到其它平台找同一首歌并取源。
 *
 * 「哪一条才算同一首歌」这件事全部交给 `rescue.ts` 的纯函数（那份有回归脚本，
 * 因为第三方搜索永不返回空，匹配写松就会播错歌）。这里只负责 IO：
 * 逐个平台搜索（**串行**，见下）→ 按匹配度取前几条 → 边取边验，命中即返回。
 */
async function rescueCrossPlatform(
  target: Song,
  ctx: RescueContext,
): Promise<{ result: UrlResult; hit: Song } | null> {
  const primary = target.source ?? 'netease'
  const pools: Song[] = []

  // 串行搜索，不是并行：实测酷狗 0.3s、腾讯冷启动 2.9s，并行等于白等腾讯两秒多；
  // 而酷狗本身命中率足够（本曲 20 条里 5 条严格匹配）。只有在酷狗这批里挑不出
  // 可用候选时，才付腾讯那份钱——取源才是真正的瓶颈，不该为搜索多等。
  for (const src of ctx.rescueOrder) {
    const budget = Math.min(RESCUE_SEARCH_BUDGET_MS, ctx.remaining())
    if (budget <= 0) break
    const warm = src === ctx.rescueOrder[0] ? ctx.prewarm() : null
    const pool = warm
      ? await withBudget(warm, budget, [] as Song[])
      : await searchRescuePool(src, ctx.keyword, budget)
    pools.push(...pool)
    // 这批里已经有可试的候选就不必再搜下一个平台
    if (pickRescueCandidates(target, pools, 1).length > 0) break
  }

  const ranked = pickRescueCandidates(target, pools, RESCUE_MAX_TRIES)
  for (const c of ranked) {
    const budget = Math.min(RESCUE_RESOLVE_BUDGET_MS, ctx.remaining())
    if (budget <= 0) break
    const r = await withBudget(fetchSongUrl(c), budget, null)
    if (!r?.url) continue
    // 命中平台提到 sources 首位：此后这首歌再播直接走能播的平台
    return {
      result: r,
      hit: {
        ...c,
        sources: [
          { id: c.id, source: c.source ?? primary },
          { id: target.id, source: primary },
        ],
      },
    }
  }
  return null
}

export async function loadAndPlay(song: Song, list?: Song[], manual = false) {
  clearAutoDelay()
  // 新一轮装载：作废可能在途的高品质热切（其异步等待回来后会被 generation 拒绝）
  cancelHqSwap(false)
  // 新装载开始：作废在途的解码预取（无缝接管走 tryAdoptGaplessHandoff，不进这里）
  releaseGaplessPrefetch()
  // 同理：上一首若在结尾前已预淡出，标记作废，否则新歌会跳过预淡出直接硬切
  resetCrossfadeOut()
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

  // 切歌淡出：旧 deck 在 200ms 内平滑降到 0 后**才**停声。
  // 不能用 fadeOut() + disposeAudio() 连着写——pause() 是同步的，
  // 元素一停斜坡就没有声源可作用，等于硬切（见 fadeOutAndRelease 注释）。
  // 用户开启「歌曲间淡入淡出」时改用其时长；关闭时保持 200ms 原行为。
  const xf = getCrossfade()
  fadeOutAndRelease(xf > 0 ? xf : FADE_OUT_MS / 1000)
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
  // 上一首的频谱残帧不应算进新歌的第一帧（起音检测复位）
  resetSpectrumSongState()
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
  // 高品质档「先出声」：这次给的是标准音质，目标音质在主进程转后台落盘。
  // 必须让用户知道 —— 界面写着「高品质」而耳朵听到 128k，不说就是一处静默的谎。
  // 但只在**本次运行的第一首**提示一次：连续点新歌时每条都弹一次会变成噪音，
  // 说明过一次用户就明白了，之后由「后台落盘 → 就绪后自动切源」机制自然收敛。
  let toldDegraded = false
  if (urlResult.degraded && !degradedNotified) {
    degradedNotified = true
    toldDegraded = true
    playerState.notice =
      '为了更快出声，这首先用标准音质播放；高品质版本正在后台缓存，就绪后会自动切换'
  }
  markDirty()
  if (toldDegraded) clearNoticeLater()

  if (!urlResult.url) {
    // 取源已结束（失败）：先复位 loadingUrlId，否则「取源中」指示灯/全局状态条
    // 会永久停在这一首上——失败分支的所有出口都只写 error/notice，没有人清它。
    playerState.loadingUrlId = null
    // 广播「这首确实取不到源」：日推订阅后会把这首从当日批次里换掉。
    // 放在自动跳歌判定**之前**——无论最终是跳下一首还是报错，这次失败都该被记住，
    // 否则「最后几首都播不了」时，前面失败的那些不会进缓存，明天还会被推出来。
    emitPlayFailure({
      key: keyOf(song),
      name: song.name,
      artists: song.artists,
      reason: urlResult.reason ?? 'missing',
      at: Date.now(),
    })
    // 记录「这首试过了」。判定改为「队列里是否还有未试过的歌」，不再用
    // 「试过的主键数 >= 队列长度」：用户边听边删时，已删歌曲的主键仍留在集合里，
    // 会把长度差填满而提前报「都找不到音源」，其实还有没试过的歌。
    // 按队列现存歌曲逐个判断后，判定与队列增删彻底解耦。
    triedNoSource.add(keyOf(song))
    playerState.autoSkipCount = triedNoSource.size
    const untried = playerState.queue.filter((s) => !triedNoSource.has(keyOf(s)))
    if (untried.length === 0) {
      // 文案必须按失败原因分开：断网时也说「都找不到音源」，等于告诉用户
      // 「这些歌本身没源」——可歌是好的，是网络断了，排查方向被引到完全错的地方。
      const reason = urlResult.reason ?? 'missing'
      playerState.error =
        reason === 'missing'
          ? '队列里的歌都找不到音源，换几首试试'
          : `队列里的歌都播不了：${FAILURE_TEXT[reason]}`
      playerState.notice = ''
      resetTriedNoSource()
      markDirty()
      return
    }
    // 只向「当前曲之后」找未试过的歌：到队尾就停，不绕回第 1 首。
    // 绕回会让「连点几首、最后那首无源」变成「突然放起十几秒前点的那首」，
    // 用户没有任何线索能解释这次切歌（详见 pickUntriedAfter 注释）。
    const fresh = pickUntriedAfter()
    if (fresh) {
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

  // deck 池取元素（终身复用；事件只在首次创建时绑定，见 bindDeckEvents）
  const a = acquireDeckFor(urlResult.url)
  console.debug(`[dbg] 创建 audio src=${urlResult.url} volume=${a.volume} muted=${a.muted}`)

  // 接入 AnalyserNode 驱动真实频谱律动（幂等：图只建一次，deck 元素只接管一次）。
  // 跨域直链不能进图（CORS 会把输出归零、播放无声且路由无法撤销）：桌面端
  // 播本地缓存文件必安全；Web 端仅当源为同源代理（/api/audio）时接入。
  let sameOriginUrl: boolean
  try {
    sameOriginUrl = new URL(urlResult.url, location.href).origin === location.origin
  } catch {
    sameOriginUrl = false
  }
  if (window.guaq?.isDesktop || sameOriginUrl) await ensureAudioGraph(a)

  // 建音频图也是挂起点（首次要建图 + 接线，几十毫秒）：期间用户可能已点别的歌
  // （loadSeq 已推进）。不校验就会拿这一轮早已作废的 deck 去 startPlayback ——
  // acquireDeckFor 已把 audio 指向旧 deck，startPlayback 会先经 silenceOtherDecks
  // 把正在响的新歌掐掉，再起播旧歌，表现为「点了新歌，响起来的却是旧歌」。
  // 与上面两处 await 同一守卫。
  if (seq !== playerState.loadSeq) return

  startPlayback(a, song, true)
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
  // 与 startPlayback 同一条不变量：恢复播放前先保证别的 deck 没在响
  silenceOtherDecks(a)
  a.play()
    .then(() => {
      // 与 loadAndPlay 的 play() 一致：结算前可能已切歌，先做身份守卫
      if (audio !== a) return
      playerState.playing = true
      // 兜底：切歌淡出后若上一次起播被拒，出口增益会停在 0（有进度、没声音）。
      // 正常恢复播放时增益已是 1，这条斜坡是 1→1，听不出任何变化。
      // 抬增益之前必须先掐掉淡出中的旧 deck：outGate 是共用的，不掐就等于
      // 把上一首一起抬回满音量（恢复播放恰好落在切歌那 200ms 内时就会双播）。
      stopFadingDeck()
      fxChain.fadeIn(0.12)
      // 增益已被抬回 1：预淡出标记必须一并作废，否则恢复播放后不再压音量，
      // 最后 N 秒会退回满音量（预淡出静默失效）。timeupdate 会重新判定窗口。
      resetCrossfadeOut()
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
    // 顺序播放到最后一首：再点「下一首」**不绕回队首**（那是列表循环的行为）。
    // 也不能静默无反应 —— 给一条中性提示，否则按钮看起来就是失灵了。
    if (idx !== -1 && playerState.mode === 'order' && idx === q.length - 1) {
      playerState.notice = '已经是最后一首（顺序播放）'
      markDirty()
      clearNoticeLater()
      return
    }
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
    // 顺序播放的第一首再点「上一首」不绕回队尾（与 next() 的「不绕回队首」对称）
    if (idx === 0 && playerState.mode === 'order') {
      playerState.notice = '已经是第一首（顺序播放）'
      markDirty()
      clearNoticeLater()
      return
    }
    target = idx === -1 ? q[0] : q[(idx - 1 + q.length) % q.length]
  }
  // q 非空已在上方保证，两个分支都必然取到一首；此守卫只为满足类型收窄
  if (target) loadAndPlay(target)
}

export function setVolume(v: number) {
  playerState.volume = v
  // 两个 deck 同步：闲置预取 deck 若带着旧音量上场，接管瞬间会音量跳变
  for (const d of decks) d.volume = v
  persistVolume()
  markDirty()
}

/** 读当前音量（睡眠定时渐降这类非 UI 路径用，避免直接读 playerState） */
export function getVolume(): number {
  return playerState.volume
}

/**
 * 临时改音量：只改内存态与 deck，**不写 localStorage**。
 *
 * 为什么必须单独开一个：睡眠定时的结束前渐降要把音量一路压到 0，若走 `setVolume`
 * 会经 `persistVolume()` 落盘，把用户的音量偏好写成 0 —— 第二天开机发现没声音，
 * 且用户想不通为什么（界面上他从没把音量拉到 0）。渐降属于「这一次会话的临时行为」，
 * 到点还要恢复原值，所以全程不该碰存档。
 */
export function setVolumeTransient(v: number): void {
  if (!Number.isFinite(v)) return
  const clamped = Math.min(1, Math.max(0, v))
  playerState.volume = clamped
  for (const d of decks) d.volume = clamped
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
  saveMode(m)
  if (m === 'shuffle') resetShuffleForManual()
  markDirty()
}

export function cycleMode() {
  // 切换顺序来自 lib/playMode 的唯一真源（顺序 → 列表循环 → 随机 → 单曲循环）
  const next =
    PLAY_MODE_CYCLE[(PLAY_MODE_CYCLE.indexOf(playerState.mode) + 1) % PLAY_MODE_CYCLE.length]
  playerState.mode = next
  saveMode(next)
  if (next === 'shuffle') resetShuffleForManual()
  markDirty()
}

/** 停止并释放当前音频：deck 清场退回闲置，在途预取一并作废 */
function stopAudio() {
  cancelHqSwap(false)
  releaseGaplessPrefetch()
  resetCrossfadeOut()
  // 三个调用方（clearQueue / stopPlaybackForEmptyQueue / cancelLoad）都会作废在途取源，
  // 在途那一轮回来后会在 `seq !== loadSeq` 处直接 return —— 于是没人再复位 loadingUrlId，
  // 全局状态条会永久停在「取源中」，点播放也只会得到「音源仍在加载」。停播即复位。
  playerState.loadingUrlId = null
  // 停播是硬语义（清空队列 / 删掉当前曲），不该留 200ms 淡出尾巴：
  // 淡出中的旧 deck 若不在 audio 上，disposeAudio 命中不到它，会继续响到定时器到点。
  stopFadingDeck()
  disposeAudio()
}

// ── 队列增删编排：数据变更委托 queueStore，引擎负责停播/复位/加入即播 ──
// 队列数据层（queueStore）不 import 引擎，故依赖方向恒为 引擎 → queueStore。

/**
 * 调整队列顺序：仅改播放顺序，不停播、不换当前曲、不动 loadSeq。
 * 随机模式的洗牌序由 queueStore 按同一次移动重映射（保持原随机序列）。
 */
export function moveQueueItem(key: string, beforeKey: string | null): boolean {
  return queueStore.moveQueueItem(key, beforeKey)
}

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
  // 在途取源已被上面的 loadSeq 自增作废，但 loadingUrlId 是「当前是否在取源」的
  // 唯一可见信号（状态条 / 标题栏转圈）：不清它，已清空的队列会一直显示「取源中」。
  playerState.loadingUrlId = null
  markPosition()
  queueStore.clearQueue()
}

/** 加入队列；若当前无播放歌曲则自动开播 */
export function addToQueue(song: Song) {
  if (!queueStore.addToQueue(song)) return
  if (!playerState.currentSong) loadAndPlay(song, undefined, true)
}

/**
 * 批量加入队列（收藏页多选）：沿用单曲的「去重 + 无在播则开播」语义，
 * 数据层只持久化一次。队列已含第一首时 loadAndPlay 不会再重复追加。
 * @returns 实际新增数量
 */
export function addManyToQueue(songs: Song[]): number {
  const added = queueStore.addManyToQueue(songs)
  if (added > 0 && !playerState.currentSong && songs[0]) loadAndPlay(songs[0], undefined, true)
  return added
}

/**
 * 「下一首播放」：把这首插到当前曲之后（已在队列里则移过去），下一次切歌就播它。
 * 数据变更全在 queueStore（含随机模式 shuffleOrder 的优先级处理），引擎只补「无在播时开播」。
 */
export function playNext(song: Song) {
  queueStore.insertPlayNext(song)
  if (!playerState.currentSong) loadAndPlay(song, undefined, true)
}

/** 从队列移除；队列被清空（无论是否删的当前曲）即停播并复位 */
export function removeFromQueue(key: string) {
  const { removingCurrent, emptied } = queueStore.removeFromQueue(key)
  // 队列发生增删后，不再维护「已试无源」记录：被删歌曲的键若留在集合里，
  // 会让后续判定误以为「都试过了」。整体清空，交由队列现存歌曲重新判定。
  resetTriedNoSource()
  // 只有「队列被清空」才停播复位（否则会出现「队列空却仍在播」）。
  // 队列未空时**一律不停播** —— 包括删掉正在播放的那首：数据层已按模式写好续播目标
  // （pendingNext / pendingRandom，见 queueStore.removeFromQueue），ended / error 会据此
  // 在播完后接上下一首。此处停播会把这条续播约定掐断，与确认弹窗「删除后会继续播完，
  // 再切到下一首」的承诺相反；当前曲留在 currentSong 上（幽灵态，队列页有专门提示行）。
  if (emptied) {
    stopPlaybackForEmptyQueue()
    return
  }
  if (!removingCurrent) return
  notifyCurrentRemoved()
}

/** 当前曲已被移出队列但仍在播：给一条可见提示，说明它播完会自动切走 */
function notifyCurrentRemoved() {
  const song = playerState.currentSong
  if (!song) return
  playerState.notice = `《${song.name}》已移出队列，播完自动切下一首`
  markDirty()
  clearNoticeLater()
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
  // 同 clearQueue：队列已被移空，在途取源也已被 loadSeq 作废，
  // 但「取源中」的可见标记必须一起复位，否则状态条永久停在这一首。
  playerState.loadingUrlId = null
  markDirty()
  markPosition()
}

/**
 * 取消「正在准备音源」的这一次起播（用户点全局状态条的「取消」）。
 *
 * 为什么必须显式自增 `loadSeq`：取源是 await 链（取源 → 歌词 → 建图），
 * 用户此刻取消，如果不作废这一轮，几百毫秒后结果落地仍会建 Audio、开始播 ——
 * 表现就是「点了取消，过一会儿自己响起来」。这与 clearQueue 是同一类竞态。
 *
 * 不动队列：用户取消的是「这一次播放」，歌还留在队列里，点一下就能重来。
 * 因此这里只清当前曲与播放态，**不清 queue**（清队列由 clearQueue 负责）。
 */
export function cancelLoading(): void {
  if (playerState.loadingUrlId === null) return
  clearAutoDelay()
  ++playerState.loadSeq
  resetTriedNoSource()
  // 结算活跃聆听段：取源中若已开过计时段，不能让秒数挂到下一次播放上
  stopTrack()
  stopAudio()
  playerState.loadingUrlId = null
  playerState.currentSong = null
  playerState.playing = false
  playerState.currentTime = 0
  playerState.duration = 0
  playerState.lyrics = []
  playerState.error = ''
  playerState.notice = '已取消这次加载，点歌曲可重新开始'
  markDirty()
  markPosition()
  clearNoticeLater()
}

/** 手动关闭全局状态条上的提示（notice / error）。引擎自己的定时器仍会兜底清除 notice */
export function dismissNotice(): void {
  if (!playerState.notice && !playerState.error) return
  playerState.notice = ''
  playerState.error = ''
  markDirty()
}

/** 批量移除队列；keys 为复合主键数组。队列被清空（无论是否删的当前曲）即停播并复位 */
export function removeManyFromQueue(keys: string[]) {
  const { removingCurrent, emptied } = queueStore.removeManyFromQueue(keys)
  // 同 removeFromQueue：队列增删后清空「已试无源」记录，避免残留键污染判定。
  resetTriedNoSource()
  // 同 removeFromQueue：只有队列被清空才停播复位；删掉当前曲但队列未空时继续播完再续播
  if (emptied) {
    stopPlaybackForEmptyQueue()
    return
  }
  if (removingCurrent) notifyCurrentRemoved()
}

// ── 开发期热更新收尾（否则每次改引擎都会留下一代「停不掉的孤儿音轨」）──
//
// 媒体元素一旦开始播放就不会被 GC，也不会因为模块被替换而暂停。Vite 替换本模块时，
// 旧一代的 decks 数组与 audio 引用随之消失，新实例拿到的是空池子 —— 用户按暂停、
// 切歌都命中不到那些元素，听感就是「几首歌一起放，而且停不下来」。
// 这是 development（网页端尤其明显）唯一能造成**持续**多轨并存的路径。
//
// 三层保险，缺一不可：
//   ① 跨代登记：每个 deck 创建时登记到 window 上的 Set（跨 HMR 存活）；
//      新实例求值时先把上一代登记的元素**全部硬停**。这一层不依赖任何回调，
//      是唯一在「HMR 边界被上层吞掉、dispose 没走」时仍然生效的保险。
//   ② HMR dispose：正常替换路径下，模块被替换前主动硬停整池。
//   ③ 运行期审计：每秒扫一遍池子，把「非活跃、非淡出、却在响」的元素硬停。
//      silenceOtherDecks 只在「有新歌起播」时兑现不变量，审计补上时间维度。
//
// 注意 ① 不能写成 ② 的 else 分支：dev 下 import.meta.hot 一定存在，
// 写成 if/else 会让 ① 永远不执行（这个坑真的踩过，网页端一直复现）。
type HotCtx = { dispose(cb: () => void): void }
// 注意必须写成 `import.meta.env.DEV`（不能加可选链 `?.`）：Vite 的 define 是
// 文本级替换，`import.meta.env?.DEV` 匹配不到，IS_DEV 就退化成运行期变量，
// 生产包里那一整段 dev 兜底也就 tree-shake 不掉。写法改回去前先看产物。
const IS_DEV: boolean = (import.meta as unknown as { env: { DEV: boolean } }).env.DEV

/** 本代 deck 登记表（仅 dev）。跨代共用同一个 Set 引用，供下一代启动时一次性硬停。 */
let devPool: Set<HTMLAudioElement> | null = null

/** createDeck 时调用：把元素登记进本代池子（生产环境为空操作） */
function devRegisterDeck(el: HTMLAudioElement): void {
  devPool?.add(el)
}

/** 停掉一个元素并吞掉异常（上一代元素可能已被浏览器回收） */
function hardStopQuietly(el: HTMLAudioElement): boolean {
  try {
    el.pause()
    el.removeAttribute('src')
    el.load()
    return true
  } catch {
    return false
  }
}

if (IS_DEV) {
  const g = globalThis as unknown as { __guaqAudioPool?: Set<HTMLAudioElement> }
  const prev = g.__guaqAudioPool
  if (prev && typeof prev.forEach === 'function') {
    let killed = 0
    prev.forEach((el) => {
      if (hardStopQuietly(el)) killed++
    })
    if (killed > 0)
      console.warn(`[dbg] 已清理上一代热更新遗留的 ${killed} 个音频元素（否则它们会一直响）`)
  }
  devPool = new Set<HTMLAudioElement>()
  g.__guaqAudioPool = devPool
}

const hotCtx = (import.meta as unknown as { hot?: HotCtx }).hot

// 运行期审计：起播点的清场只在「有新歌起播」时生效；若某条未知路径让一个 deck
// 在没有新起播的情况下继续出声，用户按暂停也停不下它。每秒扫一遍池子
// （最多两个元素，开销可忽略），把不变量在时间维度上持续兑现。
const auditTimer: ReturnType<typeof setInterval> = setInterval(() => {
  for (const d of decks) {
    if (d === audio || d === fadingDeck || d.paused) continue
    console.warn('[dbg] 审计：非活跃 deck 仍在出声，已强制停止')
    hardStopDeck(d)
  }
}, 1500)
{
  const t = auditTimer as unknown as { unref?: () => void }
  // Node（play:verify 的时序回放）里不让它挂住进程；浏览器里没有 unref
  if (typeof t?.unref === 'function') t.unref()
}

// 订阅主进程的高品质落盘通知。桌面端才有该方法；Web 预览整个 window.guaq 为 undefined。
// 放在模块级而不是 React effect：引擎是单例，StrictMode 双挂载不应注册两份监听。
let offHqReady: (() => void) | null = null
if (typeof window !== 'undefined' && window.guaq?.onAudioHqReady) {
  offHqReady = window.guaq.onAudioHqReady(handleHqReady)
}

if (hotCtx) {
  hotCtx.dispose(() => {
    offHqReady?.()
    offHqReady = null
    cancelHqSwap(false)
    clearInterval(auditTimer)
    for (const d of decks) hardStopQuietly(d)
    decks.length = 0
    audio = null
    fadingDeck = null
  })
}

// 网页端自查入口：dev 下在控制台可看当前有几个音轨、并一键全停。
// 用途：用户报「多首歌一起放」时先 dump() 看清对象，再 stopAll() 立刻止血。
if (IS_DEV) {
  const g = globalThis as unknown as Record<string, unknown>
  g.__guaqAudioDebug = {
    dump: () =>
      (devPool ? [...devPool] : []).map((el, i) => ({
        i,
        active: el === audio,
        fading: el === fadingDeck,
        paused: el.paused,
        currentTime: Number(el.currentTime?.toFixed?.(2) ?? 0),
        src: (el.src || '').slice(0, 120),
      })),
    stopAll: () => {
      let n = 0
      devPool?.forEach((el) => {
        if (hardStopQuietly(el)) n++
      })
      decks.length = 0
      audio = null
      fadingDeck = null
      return n
    },
  }
}
