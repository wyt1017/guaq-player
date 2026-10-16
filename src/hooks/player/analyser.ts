// Web Audio 频谱模块（重构 P1 步骤 5）。
//
// 从 usePlayer.ts 抽出频谱相关逻辑：接入图、读取能量/柱状数据、以及新增的释放逻辑。
// 本模块持有 AudioContext 及其节点（引擎只持有 <audio> 元素，通过参数传入 attachAnalyser）。
// 与 store 的唯一耦合是「是否在播放」这一门控——读 playerState.playing，避免把 React 带进来。
import { playerState } from './state'

let analyser: AnalyserNode | null = null
let audioCtx: AudioContext | null = null
let freqData: Uint8Array | null = null
// 当前曲的 source 节点：releaseAnalyser 时需 disconnect，避免长会话在同一 AudioContext
// 上累积 MediaElementSource 节点（每个 source 永久连着 destination，不被 GC 回收）。
let srcNode: MediaElementAudioSourceNode | null = null
// 频谱基准（慢速跟随响度，用于对比拉伸）
let _spectrumRef = 1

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
    // 取 source 后立刻接入 analyser：这两步之间没有其它可抛错的操作
    const src = audioCtx.createMediaElementSource(a)
    src.connect(an)
    srcNode = src
    analyser = an
    freqData = new Uint8Array(an.frequencyBinCount)
    analysed.add(a)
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
  } catch {
    /* 节点已断开等场景忽略 */
  }
  srcNode = null
  analyser = null
  freqData = null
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
 * 读取连续簇的频谱能量（每条柱一个值，0..1）。频谱不可用/未播放时返回全低于阈值，由调用方回落。
 * 逐柱真实频段驱动：把 analyser 的 64 个 bin 映射到 count 个柱，每柱取对应频段的均值并做动态归一，
 * 使每根条跟随对应频率区的真实能量变化。
 */
export function readSpectrumBars(count: number): number[] {
  const out = new Array<number>(count).fill(0)
  if (!analyser || !freqData || !playerState.playing || count <= 0) return out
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
