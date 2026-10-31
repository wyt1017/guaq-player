// Web Audio 频谱模块（重构 P1 步骤 5）。
//
// 从 usePlayer.ts 抽出频谱相关逻辑：接入图、读取能量/柱状数据、以及新增的释放逻辑。
// 本模块持有 AudioContext 及其节点（引擎只持有 <audio> 元素，通过参数传入 attachAnalyser）。
// 与 store 的唯一耦合是「是否在播放」这一门控——读 playerState.playing，避免把 React 带进来。
import { playerState } from './state'
import { bandBytes } from '../../lib/audio/spectrumBands'
import { fxChain } from '../../lib/audio/fxChain'
import { syncFxToEngine } from '../useFxSettings'

let analyser: AnalyserNode | null = null
let audioCtx: AudioContext | null = null
let freqData: Uint8Array | null = null
// 当前曲的 source 节点：releaseAnalyser 时需 disconnect，避免长会话在同一 AudioContext
// 上累积 MediaElementSource 节点（每个 source 永久连着 destination，不被 GC 回收）。
let srcNode: MediaElementAudioSourceNode | null = null
// 频谱基准（慢速跟随响度，用于对比拉伸）
let _spectrumRef = 1

// ── 粒子空间专用的「细节分析节点」 ──
//
// 为什么不在主节点上改 fftSize：主节点是 fftSize=128（64 bins），在 48kHz 下每 bin 约 375Hz，
// 低频只有 0–2 个 bin，无法可靠区分 kick / bass。若直接把主节点改成 1024，
// readEnergy 取前 32 个 bin 的含义会从「0–12kHz」变成「0–1.5kHz」，
// readSpectrumBars 的视觉性格也会跟着变 —— 那是对现有频谱的回归。
// 所以并联一个独立节点，只给粒子空间用，主节点一个参数都不动。
let detail: AnalyserNode | null = null
let detailFreq: Uint8Array | null = null
let detailTime: Uint8Array | null = null
// 0 增益 sink：AnalyserNode 只有处在「通向 destination」的图上才会被处理；
// 直接 det.connect(destination) 会和主节点重复出声（+6dB），用 0 增益挂进去既被处理又不出声。
let silentSink: GainNode | null = null

// onset（起音）检测状态：spectral flux 的 EMA 均值/方差 + attack/release 包络
let prevSpec: Float32Array | null = null
let fluxMean = 0
let fluxVar = 0
let onsetEnv = 0
let lastFrameAt = 0

// 已接入过 Analyser 的 audio 元素（createMediaElementSource 重复调用会抛错）
const analysed = new WeakSet<HTMLAudioElement>()

/** 供调试输出：当前 AudioContext 状态（未创建时返回 'n/a'） */
export function audioContextState(): string {
  return audioCtx?.state ?? 'n/a'
}

/**
 * 把 <audio> 接入 Web Audio 频谱图。
 *
 * 注意 createMediaElementSource 会抢占该元素的默认输出：一旦接入，声音只能经由
 * 音频图送达扬声器。因此必须确保 (1) AudioContext 已处于 running，(2) 分析节点一路
 * 连接到 destination。否则会出现「播放着却没声音、频谱条也不动」——这正是本函数
 * 要防住的故障。做法：先 await resume 到 running，再一次性完整建图，且把
 * createMediaElementSource 放到最后一步（它成功后路由不可撤销），使任何失败都落在
 * 「尚未接管元素」阶段，出错兜底为不接入（元素保持天然播放，声音正常，只是没有频谱）。
 */
export async function attachAnalyser(
  a: HTMLAudioElement,
  stillCurrent?: () => boolean,
): Promise<void> {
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
    // await 期间用户可能已切歌（引擎的 audio 已指向新元素或为空）：此时旧元素
    // 若仍建图，会留下一个永久连着 destination 且无人 disconnect 的 source 节点。
    // 由调用方传入的校验回调判断元素是否仍是当前音源。
    if (stillCurrent && !stillCurrent()) return
    console.debug(`[dbg] audioCtx state=${audioCtx.state}`)
    if (audioCtx.state !== 'running') {
      // 实在无权 resume：不接入，元素保持原生输出，保证有声音
      console.warn('[dbg] AudioContext 未 running，放弃接入频谱，保持原生输出')
      return
    }
    // 建图顺序：先建好 analyser 并把它连到 destination，**最后**才 createMediaElementSource。
    // 因为 createMediaElementSource 一旦成功，该元素的输出就被音频图接管，规范上没有
    // 「撤销路由」的操作；若之后 createAnalyser/connect 再抛错，声音既不在元素原生输出、
    // 也没接进 destination，会变成「显示在播却完全无声」。把取 source 放最后，
    // 使所有可能失败的步骤都落在「尚未接管元素」的阶段，失败即保持原生输出。
    const an = audioCtx.createAnalyser()
    an.fftSize = 128
    an.smoothingTimeConstant = 0.82
    // 默认 maxDecibels=-30 会让现代母带的低频恒饱和在 230~255，歌曲间无差异；
    // 抬高到 -12dB 恢复动态空间，节拍起伏才能体现在字节数据上
    an.minDecibels = -85
    an.maxDecibels = -12
    an.connect(audioCtx.destination)

    // 细节节点单独建、单独兜底：任何一步失败都只影响粒子空间，
    // 绝不能拖垮主频谱与声音（宁可粒子视图退化成时间驱动，也不能没声音）。
    let det: AnalyserNode | null = null
    let sink: GainNode | null = null
    try {
      det = audioCtx.createAnalyser()
      det.fftSize = 1024
      // 0.35 而不是 0.55：0.55 对起音（onset）太钝，鼓点会「糊」过去，
      // 表现为「起音推亮度/点尺寸」的脉冲软绵绵、跟不上拍。主节点的 0.82 不受影响。
      det.smoothingTimeConstant = 0.35
      det.minDecibels = -85
      det.maxDecibels = -12
      // 0 增益 sink 把 det 挂进「通向 destination」的图里，既被处理又不出声
      sink = audioCtx.createGain()
      sink.gain.value = 0
      det.connect(sink)
      sink.connect(audioCtx.destination)
    } catch (err) {
      console.warn('[dbg] 粒子音频节点创建失败，退化为时间驱动:', err)
      try {
        det?.disconnect()
        sink?.disconnect()
      } catch {
        /* ignore */
      }
      det = null
      sink = null
    }

    // 构建持久效果链（若内部 build 失败会自动降级为干声直通，不影响下面接线与出声）。
    // 放在 createMediaElementSource 之前：fx 同样属于「先搭好、最后才接管元素」安全区
    // 的一部分；build 幂等，跨歌曲只真正构建一次，节点与旋转相位得以连续。
    fxChain.build(audioCtx)

    // 取 source 后先送入效果链，再由链的输出接到主 analyser（an 必然存在）。
    // 粒子细节节点 det 的连接放到下方 det 块里（det 可能创建失败）。
    const src = audioCtx.createMediaElementSource(a)
    src.connect(fxChain.input)
    fxChain.output.connect(an)
    srcNode = src
    analyser = an
    freqData = new Uint8Array(an.frequencyBinCount)
    analysed.add(a)
    // 把存档里的总开关/参数同步进节点（链首次 build 或跨歌曲复用都需要），确保首歌即生效
    syncFxToEngine()

    // 主链路已接通。这里失败只丢粒子音频特征，绝不回滚、绝不关闭 AudioContext
    if (det) {
      try {
        // 粒子细节节点从效果链输出取信号（处理后声音），不再直连 src，避免重复 +6dB
        fxChain.output.connect(det)
        detail = det
        silentSink = sink
        detailFreq = new Uint8Array(det.frequencyBinCount)
        detailTime = new Uint8Array(det.fftSize)
        resetOnsetState()
      } catch (err) {
        console.warn('[dbg] 粒子音频节点接入失败，退化为时间驱动:', err)
        try {
          det.disconnect()
          sink?.disconnect()
        } catch {
          /* ignore */
        }
        detail = null
        silentSink = null
        detailFreq = null
        detailTime = null
      }
    }
    console.debug('[dbg] 频谱接入成功 analyser+destination 已连')
  } catch (err) {
    console.warn('[dbg] 频谱接线异常:', err)
    try {
      audioCtx?.close()
    } catch {
      /* ignore */
    }
    audioCtx = null
    analyser = null
    freqData = null
    srcNode = null
  }
}

/**
 * 断开当前曲的频谱节点（换歌/停播时调用）。
 * 保留 audioCtx 本身以便复用，仅 disconnect 本曲的 source/analyser——否则每次换歌都会在
 * 同一 AudioContext 上挂一份永不回收的节点，长会话下持续累积。
 */
export function releaseAnalyser(): void {
  try {
    srcNode?.disconnect()
    analyser?.disconnect()
    // 细节节点与它的 0 增益 sink 也要断：不断开的话，每换一首歌就会在同一个
    // AudioContext 上多留一份「永久通向 destination」的节点，长会话下持续累积。
    detail?.disconnect()
    silentSink?.disconnect()
    // 断开持久效果链到本曲 analyser 的输出：outGate.disconnect() 只断其到 an/det 的
    // 输出，fx 内部链路保持；否则 outGate 会跨歌曲累积对每个旧 analyser 的连接引用。
    if (fxChain.isBuilt) fxChain.output.disconnect()
  } catch {
    /* 节点已断开等场景忽略 */
  }
  srcNode = null
  analyser = null
  freqData = null
  detail = null
  detailFreq = null
  detailTime = null
  silentSink = null
  resetOnsetState()
}

/** 重置起音检测的内部状态（换歌 / 重新建图时调用） */
function resetOnsetState(): void {
  prevSpec = null
  fluxMean = 0
  fluxVar = 0
  onsetEnv = 0
  lastFrameAt = 0
}

// ── 每帧复用的输出缓冲 ────────────────────────────────────────────
// readSpectrumBars / readAudioFrame 在 rAF 里每帧被调，每次 new 一套输出对象
// 是纯 GC churn（60fps × 2 个消费方）。按柱数分档复用，上限 4 档兜底
// （现役消费方只有 28 / 64 两档；万一未来出现更多档位，清空重来即可）。
//
// ⚠️ 返回的是**共享数组**：调用方必须在当帧内就地消费（拷进自己的 levels），
// 不许跨帧持有引用 —— 下一帧会覆写。现役两个消费方（Spectrum.tsx:57、
// SpectrumWave.tsx:68）都是 tick 内同步消费，符合约定。
const SCRATCH_CAP = 4
const barsScratch = new Map<number, number[]>()
const bandScratch = new Map<number, Float32Array>()

function takeScratch<T>(m: Map<number, T>, key: number, make: (n: number) => T): T {
  let v = m.get(key)
  if (!v) {
    if (m.size >= SCRATCH_CAP) m.clear()
    v = make(key)
    m.set(key, v)
  }
  return v
}

/**
 * 读取当前频谱能量（0~1）。播放中返回真实音频数据，暂停或频谱不可用时返回 0。
 * 已改为按当前帧的峰值做动态归一化，能量会随音乐起伏而不是固定饱和。
 * 由律动可视化组件在 rAF 里轮询，避免走 React 状态造成每帧 re-render。
 */
export function readEnergy(): number {
  if (!analyser || !freqData || !playerState.playing) return 0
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
 * 读取连续簇的频谱能量（每条柱一个值，0..1）。频谱不可用/未播放时返回全 0，由调用方回落。
 *
 * **频段映射见 `lib/audio/spectrumBands.bandBytes`**：对数频段 40Hz~16kHz + 粉噪补偿。
 * 旧实现用主节点（128 FFT / 64 bin / 375Hz 每 bin）+ `pow(b/count,1.7)` 分柱，两个后果：
 *   - 一半以上的柱子落在 10kHz 以上，流行乐在那里没有能量 → 高频柱子常年贴地不动；
 *   - 1~8kHz 这段真正有内容的区间被压进十几根柱子，层次出不来。
 * 现在优先读**细节节点**（1024 FFT / 512 bin / 47Hz 每 bin），低频分层与高频覆盖同时解决；
 * 细节节点建不出来时退回主节点，映射逻辑不变（只是 bin 更粗）。
 *
 * AGC 仍留在本函数（快攻慢放 + 50 的下限）：`bandBytes` 只负责「倾斜后的字节值」，
 * 归一集中在一处，避免两处 AGC 互相打架。
 */
export function readSpectrumBars(count: number): number[] {
  // 共享输出缓冲（见上方 SCRATCH_CAP 注释）：零填充后即使提前 return 也安全
  const out = takeScratch(barsScratch, count, (n) => new Array<number>(n).fill(0))
  out.fill(0)
  if (!playerState.playing || count <= 0 || !audioCtx) return out

  const node = detail && detailFreq ? detail : analyser && freqData ? analyser : null
  const buf = node === detail ? detailFreq : freqData
  if (!node || !buf) return out
  try {
    node.getByteFrequencyData(buf as Uint8Array<ArrayBuffer>)
  } catch {
    return out
  }
  if (buf.length < 2) return out

  const raw = takeScratch(bandScratch, count, (n) => new Float32Array(n))
  const tilted = bandBytes(buf, audioCtx.sampleRate, node.fftSize, count, undefined, raw)

  // 全局 AGC：快攻慢放。峰值保留各柱相对比例（不抹平差异），
  // 响段整体抬高、间奏缓慢回落；下限 50 避免静音段放大噪声
  let framePeak = 1
  for (let b = 0; b < count; b++) if (tilted[b] > framePeak) framePeak = tilted[b]
  if (framePeak > _spectrumRef) _spectrumRef = framePeak
  else _spectrumRef = Math.max(50, _spectrumRef + (framePeak - _spectrumRef) * 0.04)
  for (let b = 0; b < count; b++) {
    out[b] = Math.min(1, Math.max(0, tilted[b] / _spectrumRef))
  }
  return out
}

// ────────────────────────────────────────────────────────────────────────────
// 粒子空间的音频特征（M2）
// ────────────────────────────────────────────────────────────────────────────

/** 一帧音频特征，全部 0–1 */
export interface AudioFrame {
  /** 低频 0–1（kick / bass） */
  low: number
  /** 中频 0–1 */
  mid: number
  /** 高频 0–1 */
  high: number
  /** 均方根响度 0–1 */
  rms: number
  /** 起音强度 0–1（spectral flux 的 z-score，过 attack/release 包络） */
  onset: number
}

/** 分频边界（Hz）。1024 FFT 在 48kHz 下 bin 宽约 46.9Hz */
const BAND_LOW_HZ = 250
const BAND_MID_HZ = 2000
const BAND_HIGH_HZ = 8000

/**
 * readAudioFrame 的共享返回对象：60fps 下每次 new 一个 5 字段对象是纯 GC churn。
 * ⚠️ 共享引用：调用方必须**当帧就地逐字段消费**（ParticleStage 即刻拷进自己的
 * audio 对象），不许跨帧持有 —— 下一帧会覆写。
 */
const sharedFrame: AudioFrame = { low: 0, mid: 0, high: 0, rms: 0, onset: 0 }

function meanBand(data: Uint8Array, from: number, to: number): number {
  if (to <= from) return 0
  let sum = 0
  for (let i = from; i < to; i++) sum += data[i]
  // /255 归一到 0–1，再 pow(·,1.3) 轻微抬中低段：字节频谱天然偏低频，
  // 不抬的话 low/mid/high 三条曲线永远贴在 0.1 以下，视觉上「没有反应」
  return Math.pow(sum / (to - from) / 255, 1.3)
}

/**
 * 读取一帧音频特征。未接入 / 暂停 / 出错时返回 null，调用方据此退化为时间驱动。
 *
 * **每帧只调一次**（在 rAF 里），两次 getByte*Data 在 60fps 下开销远小于 1ms。
 * 注意这里读的是**并联的 1024 FFT 细节节点**，主分析节点（128 FFT）的参数与行为完全没动，
 * Spectrum / usePulse 不受任何影响。
 */
export function readAudioFrame(now: number = performance.now()): AudioFrame | null {
  if (!detail || !detailFreq || !detailTime) return null
  if (!playerState.playing) {
    // 暂停时不要继续读旧频谱，否则画面会「卡在最后一帧的鼓点」。
    // 只清 prevSpec（下次第一帧不算 flux），保留 EMA 均值/方差，恢复播放后不会假起音。
    prevSpec = null
    onsetEnv = 0
    return null
  }
  try {
    detail.getByteFrequencyData(detailFreq as Uint8Array<ArrayBuffer>)
    detail.getByteTimeDomainData(detailTime as Uint8Array<ArrayBuffer>)
  } catch {
    return null
  }

  const bins = detailFreq.length
  const binHz = (audioCtx?.sampleRate ?? 48000) / detail.fftSize
  const iLow = Math.max(1, Math.round(BAND_LOW_HZ / binHz))
  const iMid = Math.max(iLow + 1, Math.round(BAND_MID_HZ / binHz))
  const iHigh = Math.min(bins, Math.round(BAND_HIGH_HZ / binHz))

  const low = meanBand(detailFreq, 1, iLow)
  const mid = meanBand(detailFreq, iLow, iMid)
  const high = meanBand(detailFreq, iMid, iHigh)

  // RMS：时域字节以 128 为零点，×2.2 把常见流行乐的响度拉到 0.5 上下
  let sq = 0
  for (let i = 0; i < detailTime.length; i++) {
    const v = (detailTime[i] - 128) / 128
    sq += v * v
  }
  const rms = Math.min(1, Math.sqrt(sq / detailTime.length) * 2.2)

  // 起音：对 1..iHigh 做 spectral flux（只累加正向差），再对 flux 序列做
  // EMA 均值/方差的 z-score —— 这样「一直很响」的段落不会被误判成起音，
  // 只有「相对当前平均水平的突然抬升」才算。
  const dt = lastFrameAt ? Math.min(0.1, Math.max(0.001, (now - lastFrameAt) / 1000)) : 0.016
  lastFrameAt = now

  let target = 0
  if (prevSpec && prevSpec.length === bins) {
    let flux = 0
    for (let i = 1; i < iHigh; i++) {
      const d = detailFreq[i] - prevSpec[i]
      if (d > 0) flux += d
    }
    flux /= Math.max(1, iHigh - 1)
    const std = Math.sqrt(fluxVar)
    const z = (flux - fluxMean) / (std + 1e-4)
    target = Math.max(0, Math.min(1, z / 3))
    fluxMean += (flux - fluxMean) * 0.06
    const dev = flux - fluxMean
    fluxVar += (dev * dev - fluxVar) * 0.06
  }
  if (!prevSpec || prevSpec.length !== bins) prevSpec = new Float32Array(bins)
  for (let i = 0; i < bins; i++) prevSpec[i] = detailFreq[i]

  // attack 快 / release 慢：鼓点要「打得出来」，又不能一帧就消失
  const attack = 1 - Math.exp(-dt * 30)
  const release = 1 - Math.exp(-dt * 6)
  onsetEnv += (target - onsetEnv) * (target > onsetEnv ? attack : release)

  sharedFrame.low = low
  sharedFrame.mid = mid
  sharedFrame.high = high
  sharedFrame.rms = rms
  sharedFrame.onset = Math.min(1, onsetEnv)
  return sharedFrame
}
