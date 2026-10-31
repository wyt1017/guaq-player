// 频谱柱的频段映射（纯函数，无 Web Audio 依赖，便于单测与数值验证）。
//
// 为什么需要这一层：AnalyserNode 的 `getByteFrequencyData` 给的是**线性频段**的 dB 值，
// 而音乐能量是按倍频程衰减的（典型流行乐约 -5dB/oct）。直接线性分柱会得到两条坏结果：
//   1. 一半以上的柱子指向 10kHz 以上——流行乐在那里几乎没有能量，柱子常年贴地不动；
//   2. 真正有内容的 1~8kHz 被压进十几根柱子，挤在一起看不出层次。
// 这是「高频几乎不动」的根因（与取源、音效链都无关）。
//
// 做法：对数频段（40Hz~16kHz）+ 粉噪补偿倾斜，把「听感上等响」的频率映射成等高的柱子。

/** 频段下限：40Hz 以下对听感贡献极小，且 1024 FFT 的 bin 宽约 47Hz，再低也分不出来 */
export const SPECTRUM_FMIN = 40
/** 频段上限：16kHz 之后基本是「空气感」，映射进去只会得到一排无效柱子 */
export const SPECTRUM_FMAX = 16000
/** 倾斜起点：100Hz 以下通常是贝斯/底鼓的主体，不做补偿（否则低频柱子会被压扁） */
export const SPECTRUM_TILT_ANCHOR_HZ = 100
/** 每倍频程补偿量（dB/oct）。偏大（≥4.5）会把整条曲线顶到饱和、丢掉动态 */
export const SPECTRUM_TILT_DB_PER_OCT = 3
/** 补偿上限（dB）。封顶是为了让「本来就没有高频」的歌（如纯人声民谣）仍然显示出衰减 */
export const SPECTRUM_TILT_CAP_DB = 15
/** 与 AnalyserNode 的 min/maxDecibels 保持一致，用于字节 ↔ dB 换算 */
export const SPECTRUM_MIN_DB = -85
export const SPECTRUM_MAX_DB = -12
/**
 * 补偿的软门控（字节值，0~255）。低于 GATE_LOW 完全不给补偿，到 GATE_HIGH 给满。
 *
 * 为什么必须有：倾斜是加 dB，静音（byte 0 = -85dB）也会被抬 15dB 变成 byte 54。
 * 配合读侧「除以 AGC 基准」的归一，会出现「停播/间奏时柱子反而全满」——
 * 实测自检里就是这个现象。门控让「本来没有能量」的频段保持 0，只抬真有内容的。
 */
export const SPECTRUM_GATE_LOW = 12
export const SPECTRUM_GATE_HIGH = 48

const DB_SPAN = SPECTRUM_MAX_DB - SPECTRUM_MIN_DB

export interface BandOptions {
  fMin?: number
  fMax?: number
  tiltDbPerOct?: number
  tiltCapDb?: number
}

/** 字节值 → dB */
function byteToDb(v: number): number {
  return SPECTRUM_MIN_DB + (v / 255) * DB_SPAN
}

/** dB → 字节值（截断到 0..255） */
function dbToByte(db: number): number {
  const v = ((db - SPECTRUM_MIN_DB) / DB_SPAN) * 255
  return Math.max(0, Math.min(255, v))
}

/** 频率 → 该频率处的字节值（相邻 bin 线性插值，用来处理「频段比一个 bin 还窄」的低频） */
function sampleAt(data: Uint8Array | number[], pos: number): number {
  const n = data.length
  if (n === 0) return 0
  if (pos <= 0) return data[0]
  if (pos >= n - 1) return data[n - 1]
  const i = Math.floor(pos)
  const frac = pos - i
  return data[i] * (1 - frac) + data[i + 1] * frac
}

/**
 * 把一帧字节频谱（线性 bin）映射成 count 根对数频段的柱子。
 *
 * @param data       getByteFrequencyData 的结果
 * @param sampleRate AudioContext.sampleRate（48k 下 1024FFT → 46.9Hz/bin）
 * @param fftSize    产生 data 的那个节点的 fftSize
 * @param count      柱子数（Spectrum 28 / SpectrumWave 64）
 * @param opts       频段与倾斜参数（缺省用 SPECTRUM_* 常量）
 * @param out        可选的复用输出缓冲。本函数在 rAF 里每帧被调，
 *                   传入复用缓冲可省掉每次 new Float32Array(count) 的 GC churn；
 *                   不传则行为与纯分配版完全一致（探针脚本不受影响）。
 *                   ⚠️ 复用时调用方必须在本帧内消费完毕——缓冲会被下一帧覆写。
 * @returns 每根柱子的「倾斜后字节值」0..255，**未做全局归一**——归一交给调用方的 AGC，
 *          这样才能与既有的 `_spectrumRef` 快攻慢放逻辑保持同一套；
 *          在这里归一会让两处 AGC 互相打架。
 */
export function bandBytes(
  data: Uint8Array | number[],
  sampleRate: number,
  fftSize: number,
  count: number,
  opts: BandOptions = {},
  out?: Float32Array,
): Float32Array {
  const res = out && out.length === count ? out : new Float32Array(Math.max(0, count))
  if (count <= 0 || data.length < 2) return res

  const fMin = opts.fMin ?? SPECTRUM_FMIN
  const fMax = opts.fMax ?? SPECTRUM_FMAX
  const tilt = opts.tiltDbPerOct ?? SPECTRUM_TILT_DB_PER_OCT
  const cap = opts.tiltCapDb ?? SPECTRUM_TILT_CAP_DB
  const hzPerBin = sampleRate / fftSize
  const ratio = fMax / fMin
  const bins = data.length

  for (let b = 0; b < count; b++) {
    const f0 = fMin * Math.pow(ratio, b / count)
    const f1 = fMin * Math.pow(ratio, (b + 1) / count)
    const lo = f0 / hzPerBin
    const hi = f1 / hzPerBin

    let byte: number
    if (hi - lo < 1) {
      // 频段比一个 bin 还窄（低频端常见）：按中心频率插值，避免相邻柱子完全重复
      byte = sampleAt(data, (lo + hi) / 2)
    } else {
      const from = Math.max(0, Math.floor(lo))
      const to = Math.min(bins, Math.max(from + 1, Math.ceil(hi)))
      let s = 0
      for (let i = from; i < to; i++) s += data[i]
      byte = s / (to - from)
    }

    // 倾斜在 dB 域做：字节是 dB 的线性压缩，直接乘系数会把「声音变大」也当成「频率更高」。
    // 门控因子同样重要：没有它，静音底噪会被抬成「中等音量」（见 SPECTRUM_GATE_LOW 注释）。
    const center = Math.sqrt(f0 * f1)
    const octaves = Math.log2(Math.max(1, center) / SPECTRUM_TILT_ANCHOR_HZ)
    const gainDb = octaves > 0 ? Math.min(cap, tilt * octaves) : 0
    const gate = Math.max(
      0,
      Math.min(1, (byte - SPECTRUM_GATE_LOW) / (SPECTRUM_GATE_HIGH - SPECTRUM_GATE_LOW)),
    )
    res[b] = byte + (dbToByte(byteToDb(byte) + gainDb) - byte) * gate
  }
  return res
}
