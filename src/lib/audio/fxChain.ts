// 音效引擎核心：在唯一 AudioContext 上构建一条可旁路的效果链。
//
// 定位：纯 TS、不 import React。由 analyser.ts 在 AudioContext 进入 running 后
// 调用 build(ctx) 一次，并把本链的 input / output 接进现有频谱图。节点跨歌曲持久
// （只建一次），保证旋转相位与用户参数不被切歌打断。
//
// 安全底线（对应 AGENTS.md 兜底契约）：build 时先建立 inGate→outGate 的「干声
// 直通」兜底，再尝试搭中间链路；任何一步抛错都保留这条直通，保证「即使效果
// 初始化失败也一定有声音」。所有 setter 对节点缺失（降级态）一律静默 return。
import {
  BASS_FREQ,
  BASS_GAIN_MAX,
  EQ_BAND_COUNT,
  EQ_FREQS,
  EQ_GAIN_MAX,
  EQ_Q,
  SPATIAL_RATE_MAX,
  SPATIAL_RATE_MIN,
  type FxPresetData,
  type SpatialMode,
} from './fxPresets'
import { SURROUND_WIDTH, orbitPoint, surroundPan, widenTrim } from './spatial'

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v))
}

/**
 * 合成混响 impulse（不依赖外部音频文件）：经一阶低通的立体声噪声 + 指数衰减包络。
 * 低通让高频比低频更早衰减，听感更暖、更接近真实房间；两通道系数略不同以形成空间感。
 *
 * 噪声用**固定种子**的 PRNG，不用 Math.random：IR 只是一段噪声，换个种子听感没有
 * 可辨差异；但随机种子会让「混响尾音能量」这类自检每次跑出不同数字（实测同一份
 * 代码在 6.1e-4 ~ 1.1e-3 之间波动，阈值贴着边界就时过时不过，等于没有门禁）。
 */
function seededRandom(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function makeImpulse(ctx: AudioContext, decaySec: number): AudioBuffer {
  const rand = seededRandom(0x9e3779b9)
  const rate = ctx.sampleRate
  const len = Math.max(1, Math.floor(rate * decaySec))
  const buf = ctx.createBuffer(2, len, rate)
  for (let ch = 0; ch < 2; ch++) {
    const data = buf.getChannelData(ch)
    let lp = 0
    const lpCoef = 0.42 + ch * 0.06
    for (let i = 0; i < len; i++) {
      const t = i / len
      const white = rand() * 2 - 1
      lp = lp + lpCoef * (white - lp)
      data[i] = lp * Math.pow(1 - t, 2.2)
    }
  }
  return buf
}

/** 带 positionX/positionY/positionZ 新 AudioParam 的 PannerNode 形态（旧浏览器用 setPosition 兜底） */
type PositionalPanner = PannerNode & {
  positionX?: AudioParam
  positionY?: AudioParam
  positionZ?: AudioParam
}

/**
 * 软削波曲线：|x| ≤ knee 时**完全线性**（正常音乐一比特都不动），超过后才用 tanh
 * 平滑压顶，端点严格 < 1。
 *
 * 为什么需要它：limiter 用 DynamicsCompressor 实现，阈值一旦贴近 0dBFS 就防不住
 * 极端增益的瞬态过冲（实测 +24dB 叠加时峰值 1.18，在 destination 上直接削波）；
 * 阈值压低又会持续压缩正常音乐、产生抽吸。把「防爆」和「压缩」拆开：
 * 压缩器只负责极端电平（threshold -1dB），最后这道软削波保证永不越界。
 */
function makeSoftClipCurve(len = 4097): Float32Array {
  const curve = new Float32Array(len)
  const knee = 0.95
  for (let i = 0; i < len; i++) {
    const x = (i / (len - 1)) * 2 - 1
    const a = Math.abs(x)
    const y = a <= knee ? a : knee + (1 - knee) * Math.tanh((a - knee) / (1 - knee))
    curve[i] = Math.sign(x) * y
  }
  return curve
}

// ── 空间环绕的「自动化曲线」参数 ──
/** 每段位置曲线的时长（秒）。越长越能挺过后台定时器节流（后台 setInterval 约 1 次/分钟） */
const SPATIAL_CHUNK_SEC = 300
/** 曲线采样率（Hz）。Panner 每 128 帧才重算一次 HRTF，50Hz 已远超其分辨率 */
const SPATIAL_CTRL_HZ = 50
/** 剩余不足该值时补下一段，留足余量给被节流的定时器 */
const SPATIAL_REFILL_SEC = 120
/** 补段检查间隔：正常前台 5 秒一次，开销可忽略 */
const SPATIAL_CHECK_MS = 5000

/**
 * 效果链。导出类本身是为了让离线渲染验证脚本（scripts/fx-verify.mjs）能对每个
 * 用例 new 一个新实例——单例只能绑定第一个 AudioContext，无法一图多用。
 * 业务代码一律用下方的 fxChain 单例。
 */
export class FxChain {
  private ctx: AudioContext | null = null
  private _isBuilt = false
  // build 失败降级标记：此时 _isBuilt 仍为 true（input/output 可用、接线不能断），
  // 但中间链路已拆光，所有 setter 都会静默 return。UI 必须能区分「可用」与
  // 「接了图但效果失效」，否则会显示成已开启却完全没效果。
  private _degraded = false

  // 链首 / 链尾
  private inGate: GainNode | null = null
  private outGate: GainNode | null = null

  // 双路：干声旁路 与 效果链出口。两路并联到 outGate，用增益交叉淡化切换。
  //
  // 为什么不是「开关时改连线」：Web Audio 断开/重连会瞬时断流，产生咔哒声，且重建
  // 时机不可控。常驻双路 + 增益过渡是唯一无爆音的做法。
  //
  // 更重要的原因：**关闭音效必须是真的直通**。此前只有一条路，关闭时把 EQ 增益
  // 全置 0 就算「关」了，但信号仍然穿过 10 个 BiquadFilter 和链尾 limiter——
  // 而 limiter 阈值 -3dB、压缩比 20:1，对峰值常年在 -1dBFS 的流行乐是**持续压缩**，
  // 听感就是抽吸、发糊，用户描述成「播放时有杂音」。旁路后这条路径彻底绕开。
  private fxBypass: GainNode | null = null
  private fxWet: GainNode | null = null

  // EQ + 超重低音
  private eqFilters: BiquadFilterNode[] = []
  private bassFilter: BiquadFilterNode | null = null

  // 混响
  private convolver: ConvolverNode | null = null
  private revDry: GainNode | null = null
  private revWet: GainNode | null = null
  private revJoin: GainNode | null = null
  private currentDecay = 1

  // 空间：spatialBypass 与 panner 二选一导通
  private panner: PannerNode | null = null
  private spatialBypass: GainNode | null = null
  private spatialMode: SpatialMode = 'off'
  private spatialRate = 0.5
  private radius = 1
  private angle = 0

  // 立体声展宽（M/S 矩阵）：环绕模式的「包围感」来源，宽=1 时精确恒等
  private wIn: GainNode | null = null
  private wSplit: ChannelSplitterNode | null = null
  private wMid: GainNode | null = null
  private wSide: GainNode | null = null
  private wSidePos: GainNode | null = null
  private wSideNeg: GainNode | null = null
  private wSumL: GainNode | null = null
  private wSumR: GainNode | null = null
  private wMerge: ChannelMergerNode | null = null
  private wTrim: GainNode | null = null
  /** 环绕的声像摆动（StereoPanner 只有一个 pan 参数，排在下混之前的直通路上） */
  private pan: StereoPannerNode | null = null
  // 「环绕」模式的摆动相位（绕整圈用 angle，左右扫用 phase，两者互斥）
  private swingPhase = 0
  /**
   * 旋转的相位锚点：记录「某时刻的相位」，其余时刻用线性推演。
   *
   * 能这样推演的前提：两种模式的相位推进都是 `相位 += 角速度 × Δt`（不含微分方程），
   * 位置再由 sin/cos 求出 —— 因此任意时刻的相位都能正推，改速率时也能原地重锚，
   * 不需要「每帧存一次状态」。
   */
  private anchorTime = 0
  private anchorSwing = 0
  private anchorAngle = 0
  /** 曲线补段定时器。**不是**旋转驱动源，只负责「提前预约下一段」 */
  private schedTimer: ReturnType<typeof setInterval> | null = null
  /** 已排到的绝对音频时间（AudioContext 时钟）；0 表示未排 */
  private schedUntil = 0

  // 链尾防爆音
  private limiter: DynamicsCompressorNode | null = null
  private clipper: WaveShaperNode | null = null

  get isBuilt(): boolean {
    return this._isBuilt
  }

  /**
   * 链路是否真正可用（build 成功且未被降级）。
   *
   * 与 isBuilt 的区别：isBuilt 只表示「input/output 可以接线」，降级态里它同样是
   * true（否则 analyser 拿不到 input、整条主链路会断）。UI 判断能不能用、要不要
   * 提示「音效初始化失败」必须看这个。
   */
  get healthy(): boolean {
    return this._isBuilt && !this._degraded
  }

  get input(): AudioNode {
    if (!this.inGate) throw new Error('FxChain 尚未 build')
    return this.inGate
  }

  get output(): AudioNode {
    if (!this.outGate) throw new Error('FxChain 尚未 build')
    return this.outGate
  }

  /** 当前空间模式（供 UI/外部判断是否在旋转） */
  get mode(): SpatialMode {
    return this.spatialMode
  }

  build(ctx: AudioContext): void {
    if (this._isBuilt) return
    this.ctx = ctx
    try {
      this.inGate = ctx.createGain()
      this.outGate = ctx.createGain()
      this.fxBypass = ctx.createGain()
      this.fxWet = ctx.createGain()
      // 默认「关闭」态：干声 100% 直通、效果链出口静音。这两路一建好，
      // 兜底的「一定有声音」就已生效——后面任何一步失败都不会静音。
      this.fxBypass.gain.value = 1
      this.fxWet.gain.value = 0
      this.inGate.connect(this.fxBypass)
      this.fxBypass.connect(this.outGate)
      this.fxWet.connect(this.outGate)

      // ── 10 段 EQ：首段 lowshelf、末段 highshelf、其余 peaking，串联 ──
      this.eqFilters = []
      for (let i = 0; i < EQ_BAND_COUNT; i++) {
        const f = ctx.createBiquadFilter()
        if (i === 0) f.type = 'lowshelf'
        else if (i === EQ_BAND_COUNT - 1) f.type = 'highshelf'
        else f.type = 'peaking'
        f.frequency.value = EQ_FREQS[i]
        f.Q.value = EQ_Q
        f.gain.value = 0
        this.eqFilters.push(f)
      }
      for (let i = 1; i < this.eqFilters.length; i++) {
        this.eqFilters[i - 1].connect(this.eqFilters[i])
      }

      // ── 超重低音（独立 lowshelf，与 EQ 解耦） ──
      this.bassFilter = ctx.createBiquadFilter()
      this.bassFilter.type = 'lowshelf'
      this.bassFilter.frequency.value = BASS_FREQ
      this.bassFilter.gain.value = 0
      this.eqFilters[this.eqFilters.length - 1].connect(this.bassFilter)

      // ── 混响：dry 与 convolver→wet 并行，汇入 revJoin；wet 默认断开省 CPU ──
      this.revDry = ctx.createGain()
      this.revWet = ctx.createGain()
      this.revJoin = ctx.createGain()
      this.convolver = ctx.createConvolver()
      this.revDry.gain.value = 1
      this.revWet.gain.value = 0
      this.convolver.buffer = makeImpulse(ctx, this.currentDecay)
      this.bassFilter.connect(this.revDry)
      this.revDry.connect(this.revJoin)
      this.bassFilter.connect(this.convolver)
      this.convolver.connect(this.revWet)

      // ── 立体声展宽（M/S 矩阵）：环绕模式的包围感来源 ──
      //
      // 为什么不给 panner 加第二个声源（曾经的打算）：HRTF 会把输入**下混成单声道**，
      // 两路相干副本落在镜像方位上会随旋转产生移动的梳状滤波——听感是金属味、相位感，
      // 而「居中人声在左右各出现一份」正是流行乐最容易踩雷的情形。
      // M/S 展宽只改左右声道比例、不产生任何相位伪影，也不会被 panner 下混吃掉
      // （它排在下混**之前**，且环绕模式本来就不走 panner）。
      //
      // 恒等性：宽度=1 时 outL = M+S = L、outR = M-S = R，是精确恒等，
      // 所以这条矩阵可以常驻链路，不必为「关闭」再造一条旁路。
      this.wSplit = ctx.createChannelSplitter(2)
      this.wMid = ctx.createGain()
      this.wSide = ctx.createGain()
      // 强制 2 声道入口：ChannelSplitter 拿到单声道输入时**不会**上行混音
      // （实测 1 声道源 → 输出口 1 恒为静音，重构出来只剩左声道，响度直掉 6dB），
      // 所以在它前面放一个 channelCountMode=explicit 的增益节点，把单声道复制成 L=R。
      const wIn = ctx.createGain()
      wIn.channelCount = 2
      wIn.channelCountMode = 'explicit'
      wIn.channelInterpretation = 'speakers'
      this.wIn = wIn
      this.revJoin.connect(wIn)
      wIn.connect(this.wSplit)
      const l2mid = ctx.createGain()
      const r2mid = ctx.createGain()
      const l2side = ctx.createGain()
      const r2side = ctx.createGain()
      l2mid.gain.value = 0.5
      r2mid.gain.value = 0.5
      l2side.gain.value = 0.5
      r2side.gain.value = -0.5
      // splitter 的 channelCount 固定等于输出口数（2）且为 explicit，单声道源会被
      // 上行混成 L=R，因此单声道素材不会出现「只有左声道有声」
      this.wSplit.connect(l2mid, 0)
      this.wSplit.connect(r2mid, 1)
      this.wSplit.connect(l2side, 0)
      this.wSplit.connect(r2side, 1)
      l2mid.connect(this.wMid)
      r2mid.connect(this.wMid)
      l2side.connect(this.wSide)
      r2side.connect(this.wSide)

      this.wSumL = ctx.createGain()
      this.wSumR = ctx.createGain()
      this.wSidePos = ctx.createGain()
      this.wSideNeg = ctx.createGain()
      this.wTrim = ctx.createGain()
      this.wMerge = ctx.createChannelMerger(2)
      // 恒等默认：S 以 +1/−1 汇入（= 宽度 1），展宽由 setWiden 调整
      this.wSidePos.gain.value = 1
      this.wSideNeg.gain.value = -1
      this.wMid.connect(this.wSumL)
      this.wMid.connect(this.wSumR)
      this.wSide.connect(this.wSidePos)
      this.wSide.connect(this.wSideNeg)
      this.wSidePos.connect(this.wSumL)
      this.wSideNeg.connect(this.wSumR)
      this.wSumL.connect(this.wMerge, 0, 0)
      this.wSumR.connect(this.wMerge, 0, 1)
      this.wMerge.connect(this.wTrim)

      // ── 空间：直通 gain 与 HRTF panner 都从展宽出口取信号，panner 默认不接 limiter ──
      this.spatialBypass = ctx.createGain()
      this.spatialBypass.gain.value = 1
      this.panner = ctx.createPanner()
      this.panner.panningModel = 'HRTF'
      this.panner.distanceModel = 'inverse'
      this.panner.refDistance = 0.5
      this.panner.maxDistance = 12
      // rolloffFactor=0：**不做距离衰减**，只保留 HRTF 的方位染色。
      // 实测（scripts/fx-verify.mjs）：rolloff 0.5 + 半径 0.9 会让开启空间音频后
      // 整体响度直接掉约 6.5dB，用户感知是「一开 3D 声音就变小了」，非常像 bug。
      // 音乐播放器的「3D」要的是绕头的方位感，不是「声源在几米外」，所以关掉衰减。
      this.panner.rolloffFactor = 0
      this.wTrim.connect(this.spatialBypass)
      this.wTrim.connect(this.panner)

      // 声像只服务环绕，挂在下混之前的直通路上：非环绕时 pan 恒为 0，
      // 而 pan=0 对立体声输入是精确恒等（不衰减、不串音），所以可以常驻。
      this.pan = ctx.createStereoPanner()
      this.pan.pan.value = 0

      // ── 链尾 limiter（防爆音）→ fxWet ──
      //
      // threshold 定在 -1dB，不是更保险的 -3dB：流行乐的峰值常年停在 -1dBFS 附近，
      // -3dB + 20:1 + 0.15s 释放等于**持续压缩**，听感是抽吸、发糊、人声发毛，
      // 用户会直接描述成「播放时有杂音」。抬到 -1dB 后正常音乐基本不触发，
      // 只有用户把 EQ 全推满、重低音拉满把电平顶爆时才介入兜底。
      // attack 3ms：防爆靠阈值贴近 0dBFS，而不是靠抢瞬态——攻击越猛越容易削出失真。
      this.limiter = ctx.createDynamicsCompressor()
      this.limiter.threshold.value = -1
      this.limiter.knee.value = 0
      this.limiter.ratio.value = 20
      this.limiter.attack.value = 0.003
      this.limiter.release.value = 0.25
      // 压缩器后面再串一道软削波兜底：压缩器管不住的那点瞬态过冲由它吃掉，
      // 且因为 knee=0.95，正常音乐根本不进非线性区。
      this.clipper = ctx.createWaveShaper()
      this.clipper.curve = makeSoftClipCurve()
      // 2x 过采样：软削波会产生高频谐波，过采样能把 aliasing 压到听不到的程度
      this.clipper.oversample = '2x'
      this.spatialBypass.connect(this.pan)
      this.pan.connect(this.limiter)
      this.limiter.connect(this.clipper)
      // 效果链出口进 fxWet（不是直接进 outGate）：fxWet 与 fxBypass 二选一导通
      this.clipper.connect(this.fxWet)

      // 完整链路接通：inGate → eq[0]。注意**不拆** fxBypass 那条路——
      // 关闭态仍要 100% 走它，两条路靠 setBypass 做交叉淡化。
      this.inGate.connect(this.eqFilters[0])

      this._isBuilt = true
      console.debug('[dbg] 音效链 build 成功（默认旁路直通）')
    } catch (err) {
      // 保留 inGate→outGate 兜底，清理半成品中间节点
      console.warn('[dbg] 音效链 build 失败，降级为干声直通:', err)
      this.teardownPartial()
    }
  }

  /** build 失败时清理半成品，但保留 inGate/outGate 及其直连 */
  private teardownPartial(): void {
    try {
      this.eqFilters.forEach((f) => f.disconnect())
    } catch {
      /* ignore */
    }
    try {
      this.bassFilter?.disconnect()
    } catch {
      /* ignore */
    }
    try {
      this.convolver?.disconnect()
      this.revDry?.disconnect()
      this.revWet?.disconnect()
      this.revJoin?.disconnect()
    } catch {
      /* ignore */
    }
    try {
      this.panner?.disconnect()
      this.spatialBypass?.disconnect()
      this.limiter?.disconnect()
      this.clipper?.disconnect()
    } catch {
      /* ignore */
    }
    try {
      this.wIn?.disconnect()
      this.wSplit?.disconnect()
      this.wMerge?.disconnect()
      this.wTrim?.disconnect()
      this.pan?.disconnect()
    } catch {
      /* ignore */
    }
    this.eqFilters = []
    this.bassFilter = null
    this.convolver = null
    this.revDry = null
    this.revWet = null
    this.revJoin = null
    this.panner = null
    this.spatialBypass = null
    this.wIn = null
    this.wSplit = null
    this.wMid = null
    this.wSide = null
    this.wSidePos = null
    this.wSideNeg = null
    this.wSumL = null
    this.wSumR = null
    this.wMerge = null
    this.wTrim = null
    this.pan = null
    this.limiter = null
    this.clipper = null
    this.stopRotation()
    // 降级必须锁死在旁路态：中间链路已拆光，若 fxWet 还停在 1，
    // 输出端会收到「什么也没有」——表现为整个播放器静音。
    try {
      if (this.fxBypass) this.fxBypass.gain.value = 1
      if (this.fxWet) this.fxWet.gain.value = 0
    } catch {
      /* ignore */
    }
    // 标记为「已构建但降级」：input/output 仍可用，调用方接线不受影响，只是所有效果失效
    this._isBuilt = true
    this._degraded = true
  }

  // ── 参数设置（均用 setTargetAtTime 平滑，避免 zipper 噪声） ──

  /**
   * 切换「旁路 / 生效」。旁路时信号完全绕开 EQ、混响、panner 与 limiter。
   *
   * 8ms 交叉淡化：两路同时反向变化，中间会有极短的 -6dB 凹陷，但远低于人耳可辨的
   * 时长（约 20ms 以下感知为「瞬间」），比断线重连的咔哒声干净得多。
   */
  setBypass(bypass: boolean): void {
    if (!this.ctx || !this.fxBypass || !this.fxWet) return
    if (this._degraded) return
    const t = this.ctx.currentTime
    this.fxBypass.gain.setTargetAtTime(bypass ? 1 : 0, t, 0.008)
    this.fxWet.gain.setTargetAtTime(bypass ? 0 : 1, t, 0.008)
  }

  /**
   * 切歌淡出：把输出增益从当前值线性降到 0。
   *
   * 为什么用 outGate 而不是 deck.volume：outGate 是所有 deck 共用的音频图节点，
   * 一次操作就覆盖当前正在出声的那一路，不用关心现在是哪个 deck 在活跃。
   * 且由音频时钟驱动，精确不受 UI 线程节流影响。
   *
   * 与 setBypass 的交叉淡化不冲突：bypass 切的是 fxBypass/fxWet 两路的分配比例，
   * 这里调的是 outGate 的总输出，两者相乘关系，互不干扰。
   */
  fadeOut(seconds: number): void {
    if (!this.ctx || !this.outGate) return
    const t = this.ctx.currentTime
    const gain = this.outGate.gain
    gain.cancelScheduledValues(t)
    gain.setValueAtTime(gain.value, t)
    gain.linearRampToValueAtTime(0, t + seconds)
  }

  /**
   * 切歌淡入：把输出增益从 0 线性升到 1。
   *
   * 与 fadeOut 配对使用。若调用时 outGate.gain 已经不是 0（比如淡出中途又切了歌），
   * 从当前值继续升到 1，不会跳变。
   */
  fadeIn(seconds: number): void {
    if (!this.ctx || !this.outGate) return
    const t = this.ctx.currentTime
    const gain = this.outGate.gain
    gain.cancelScheduledValues(t)
    gain.setValueAtTime(gain.value, t)
    gain.linearRampToValueAtTime(1, t + seconds)
  }

  setEqBand(index: number, db: number): void {
    const f = this.eqFilters[index]
    if (!f || !this.ctx) return
    f.gain.setTargetAtTime(clamp(db, -EQ_GAIN_MAX, EQ_GAIN_MAX), this.ctx.currentTime, 0.02)
  }

  setEqAll(gains: number[]): void {
    for (let i = 0; i < this.eqFilters.length; i++) this.setEqBand(i, gains[i] ?? 0)
  }

  setBass(amount: number): void {
    if (!this.bassFilter || !this.ctx) return
    const a = clamp(amount, 0, 1)
    this.bassFilter.gain.setTargetAtTime(a * BASS_GAIN_MAX, this.ctx.currentTime, 0.02)
  }

  setReverb(wet: number, decaySec?: number): void {
    if (!this.ctx || !this.revWet || !this.revJoin || !this.convolver) return
    const w = clamp(wet, 0, 1)
    if (decaySec && Math.abs(decaySec - this.currentDecay) > 0.05) {
      this.convolver.buffer = makeImpulse(this.ctx, decaySec)
      this.currentDecay = decaySec
    }
    if (this.revDry) {
      // 干声随湿声略降，保持总响度大致稳定，避免一加混响就明显变响
      this.revDry.gain.setTargetAtTime(1 - w * 0.45, this.ctx.currentTime, 0.03)
    }
    this.revWet.gain.setTargetAtTime(w, this.ctx.currentTime, 0.03)
    // 连接管理：wet>0 接通 wet→join；否则断开，让 convolver 退出连通图、不耗 CPU
    if (w > 0.001) {
      try {
        this.revWet.connect(this.revJoin)
      } catch {
        /* 已连接 */
      }
    } else {
      try {
        this.revWet.disconnect()
      } catch {
        /* ignore */
      }
    }
  }

  /**
   * 设置展宽倍数（1 = 恒等）。用 setTargetAtTime 过渡，避免拖动/切模式时的咔哒声。
   * 侧声道以 +w / −w 双路汇入左右，因此补偿增益同步调整以保持响度。
   */
  private setWiden(width: number): void {
    const ctx = this.ctx
    if (!ctx || !this.wSidePos || !this.wSideNeg || !this.wTrim) return
    const t = ctx.currentTime
    this.wSidePos.gain.setTargetAtTime(width, t, 0.05)
    this.wSideNeg.gain.setTargetAtTime(-width, t, 0.05)
    this.wTrim.gain.setTargetAtTime(widenTrim(width), t, 0.05)
  }

  setSpatial(mode: SpatialMode, rate: number, reducedMotion: boolean): void {
    if (!this.ctx || !this.panner || !this.spatialBypass || !this.limiter) return
    const prev = this.spatialMode
    this.spatialMode = mode
    this.spatialRate = clamp(rate, SPATIAL_RATE_MIN, SPATIAL_RATE_MAX)
    // 半径统一取 1：distanceModel='inverse' 但 rolloffFactor=0（距离衰减已关），
    // 半径只改变坐标、不改变方位角，对 HRTF 输出没有可闻影响。
    this.radius = 1
    // 每次「进入」环绕都从左中位重新起摆，避免沿用上次相位导致开场就在最右
    if (mode === 'surround' && prev !== 'surround') this.swingPhase = 0
    const now = this.ctx.currentTime

    // 展宽只属于环绕：离开时宽度回 1（M/S 恒等），并把正在跑的声像曲线按住后拉回中置
    this.setWiden(mode === 'surround' ? SURROUND_WIDTH : 1)
    if (mode !== 'surround' && this.pan) {
      this.holdParam(this.pan.pan, now, 0)
      this.pan.pan.linearRampToValueAtTime(0, now + 0.2)
    }

    if (mode === 'off') {
      this.stopRotation()
      this.spatialBypass.gain.setTargetAtTime(1, now, 0.02)
      try {
        this.panner.disconnect(this.limiter)
      } catch {
        /* 未连接 */
      }
      return
    }

    // ── 环绕：不走 HRTF ──
    // 单源 panner 只能给出「一个点在动」，无论轨迹怎么改都还是「左右晃」；
    // 包围感必须来自「宽度」这个维度。所以这里把 panner 摘出链路，
    // 用「展宽 + 声像慢摆」：两耳始终有内容（宽），整体在左右之间推并停顿（动）。
    if (mode === 'surround') {
      this.spatialBypass.gain.setTargetAtTime(1, now, 0.02)
      try {
        this.panner.disconnect(this.limiter)
      } catch {
        /* 未连接 */
      }
      // 先把手上的声像按住（清掉上次退出时那条归零斜坡），再排新曲线
      if (this.pan) this.holdParam(this.pan.pan, now, 0)
      // 尊重 prefers-reduced-motion：保留宽声场，但不摆动
      if (reducedMotion) this.stopRotation()
      else this.startRotation()
      return
    }

    // ── 3D 旋转 / 反向旋转：HRTF 单源绕倾斜轨道（带俯仰） ──
    this.spatialBypass.gain.setTargetAtTime(0, now, 0.02)
    try {
      this.panner.connect(this.limiter)
    } catch {
      /* 已连接 */
    }
    if (reducedMotion) {
      // 不旋转，固定在一个宽位，仍保留 HRTF 宽声场
      this.stopRotation()
      this.angle = Math.PI / 3
      this.placePanner(now)
    } else {
      this.startRotation()
    }
  }

  /**
   * 只改角速度，其它状态不动。
   *
   * 曲线是**提前排好**的，所以改速率必须重锚 + 重排：否则要等已排的那几分钟放完
   * 才生效（拖动滑块会像「没反应」）。重锚时先 `cancelAndHoldAtTime` 把当前值按住，
   * 再从当前相位续排，听感上是平滑加速，不会跳。
   */
  setSpatialRate(rate: number): void {
    const next = clamp(rate, SPATIAL_RATE_MIN, SPATIAL_RATE_MAX)
    if (next === this.spatialRate) return
    const ctx = this.ctx
    if (!ctx || this.schedTimer === null) {
      this.spatialRate = next
      return
    }
    const now = ctx.currentTime
    // 先用旧速率把相位推进到「现在」，再换新速率——顺序反了会按新速率重算过去，产生跳变
    this.reanchor(now)
    this.spatialRate = next
    this.schedUntil = now + 0.03
    this.scheduleChunk(this.schedUntil)
  }

  /**
   * 一次性应用预设参数。
   *
   * 空间是独立维度：只有预设**显式声明** spatial 时才动它，缺省（纯音色预设，
   * 如超重低音 / 黑胶唱片）保留链上当前的空间状态。否则用户调好的「黑胶 + 3D 旋转」
   * 会在下一次点音色时被顺手关掉——这正是前一轮的体验问题。
   */
  applyPreset(data: FxPresetData, reducedMotion: boolean): void {
    this.setEqAll(data.eq)
    this.setBass(data.bass)
    this.setReverb(data.reverb, data.reverbDecay)
    if (data.spatial) {
      this.setSpatial(data.spatial, data.spatialRate ?? this.spatialRate, reducedMotion)
    }
  }

  // ── 旋转驱动：AudioParam 自动化曲线，**不用 rAF** ──
  //
  // 为什么必须换成音频时钟（历史 bug）：原本用 requestAnimationFrame 每帧写
  // `positionX/Z.setTargetAtTime`。窗口最小化 / 被别的窗口完全遮挡 / 锁屏时，
  // Chromium 会暂停或节流 rAF（Electron 的 backgroundThrottling 默认开启），
  // 于是 panner 停在最后一帧的方位——**声音还在放，但环绕不动了**，用户切回窗口
  // 才「又继续转」。实测症状是「卡在某个地方，过一会才继续环绕」。
  //
  // AudioParam 自动化由音频线程按采样精度执行，与渲染帧率、窗口可见性、
  // 定时器节流**完全无关**，因此后台播放时环绕照常转。
  // 代价是轨迹要提前采样：按 300 秒一段、50Hz 采样（每段 15000 点 ≈ 60KB/参数），
  // 通过 setValueCurveAtTime 交给音频线程，定时器只在快放完时补下一段。

  private get spatialDir(): number {
    return this.spatialMode === 'reverse' ? -1 : 1
  }

  /** 摆动相位在某时刻的取值 */
  private swingAt(t: number): number {
    return this.anchorSwing + this.spatialRate * (t - this.anchorTime)
  }

  /** 旋转角在某时刻的取值 */
  private angleAt(t: number): number {
    return this.anchorAngle + this.spatialDir * this.spatialRate * (t - this.anchorTime)
  }

  /**
   * 把某个 AudioParam 在 t 时刻「按住」，并取消其后的所有自动化。
   *
   * 为什么不能用 `cancelScheduledValues`：它按**事件起始时间**过滤，而 setValueCurve
   * 事件的起始时间在 t 之前，于是曲线会继续播到段末——接着再排新曲线就会因「事件重叠」
   * 被拒（表现为改了速率/模式却完全没反应）。`cancelAndHoldAtTime` 才是按时间点截断。
   * 老实现没有它时退化为「取消 + 显式写入当前值」。
   */
  private holdParam(param: AudioParam, t: number, value: number): void {
    try {
      if (typeof param.cancelAndHoldAtTime === 'function') {
        param.cancelAndHoldAtTime(t)
      } else {
        param.cancelScheduledValues(t)
        param.setValueAtTime(value, t)
      }
    } catch {
      try {
        param.cancelScheduledValues(t)
        param.setValueAtTime(value, t)
      } catch {
        /* ignore */
      }
    }
  }

  /** 把相位锚点移到 t 时刻，并把已排的自动化「按住」在当前位置（不跳变） */
  private reanchor(t: number): void {
    const swing = this.swingAt(t)
    const ang = this.angleAt(t)
    this.anchorSwing = swing
    this.anchorAngle = ang
    this.anchorTime = t

    // 环绕只有声像一条自动化；panner 此时已摘出链路，不必也不能按坐标按住
    if (this.spatialMode === 'surround') {
      if (this.pan) this.holdParam(this.pan.pan, t, surroundPan(swing))
      return
    }

    const p = this.panner as PositionalPanner | null
    if (!p?.positionX || !p.positionZ) return
    const pt = orbitPoint(this.spatialMode, ang, this.radius)
    this.holdParam(p.positionX, t, pt.x)
    if (p.positionY) this.holdParam(p.positionY, t, pt.y)
    this.holdParam(p.positionZ, t, pt.z)
  }

  /** 采样并提交一段运动曲线（从 startAt 起 SPATIAL_CHUNK_SEC 秒） */
  private scheduleChunk(startAt: number): void {
    const ctx = this.ctx
    const p = this.panner as PositionalPanner | null
    if (!ctx || !p?.positionX || !p.positionZ) return
    if (this.spatialMode === 'off') return

    const n = Math.round(SPATIAL_CHUNK_SEC * SPATIAL_CTRL_HZ)
    const dt = 1 / SPATIAL_CTRL_HZ

    // ── 环绕：只排声像曲线 ──
    if (this.spatialMode === 'surround') {
      if (!this.pan) return
      const pans = new Float32Array(n)
      let swing = this.swingAt(startAt)
      for (let i = 0; i < n; i++) {
        swing += this.spatialRate * dt
        pans[i] = surroundPan(swing)
      }
      this.anchorSwing = swing
      this.anchorTime = startAt + SPATIAL_CHUNK_SEC
      try {
        this.pan.pan.setValueCurveAtTime(pans, startAt, SPATIAL_CHUNK_SEC)
        this.schedUntil = startAt + SPATIAL_CHUNK_SEC
      } catch (err) {
        console.warn('[dbg] 环绕声像曲线调度失败（可能是上一段尚未到期）:', err)
      }
      return
    }

    // ── 旋转：三段坐标（带俯仰） ──
    const xs = new Float32Array(n)
    const ys = new Float32Array(n)
    const zs = new Float32Array(n)
    // 从锚点推演到 startAt：续段时 startAt 恰为锚点，推演量为 0
    let ang = this.angleAt(startAt)
    for (let i = 0; i < n; i++) {
      ang += this.spatialDir * this.spatialRate * dt
      const pt = orbitPoint(this.spatialMode, ang, this.radius)
      xs[i] = pt.x
      ys[i] = pt.y
      zs[i] = pt.z
    }
    // 段末相位即新锚点，下一段从这儿接着采样（错位会表现为每 5 分钟一次方位跳变）
    this.anchorAngle = ang
    this.anchorTime = startAt + SPATIAL_CHUNK_SEC

    try {
      p.positionX.setValueCurveAtTime(xs, startAt, SPATIAL_CHUNK_SEC)
      if (p.positionY) p.positionY.setValueCurveAtTime(ys, startAt, SPATIAL_CHUNK_SEC)
      p.positionZ.setValueCurveAtTime(zs, startAt, SPATIAL_CHUNK_SEC)
      this.schedUntil = startAt + SPATIAL_CHUNK_SEC
    } catch (err) {
      console.warn('[dbg] 空间曲线调度失败（可能是上一段尚未到期）:', err)
    }
  }

  /** 定时补段：剩余不足 SPATIAL_REFILL_SEC 就续排下一段 */
  private refill(): void {
    const ctx = this.ctx
    if (!ctx || this.schedTimer === null) return
    const now = ctx.currentTime
    if (this.schedUntil <= now) {
      // 断档（休眠唤醒 / 定时器被极端节流）：重锚到当下再续，避免从冻住的位置跳到计划轨道
      console.debug('[dbg] 空间曲线断档，重新锚定')
      this.reanchor(now)
      this.schedUntil = now + 0.03
      this.scheduleChunk(this.schedUntil)
      return
    }
    if (this.schedUntil - now < SPATIAL_REFILL_SEC) {
      // 留 1ms 间隙：两段曲线端点相接时部分实现会拒绝重叠事件
      this.scheduleChunk(this.schedUntil + 0.001)
    }
  }

  private startRotation(): void {
    const ctx = this.ctx
    if (!ctx) return
    // 已在旋转（切模式重入）：先把相位冻结在当前位置，再按新模式的规则重新起摆
    if (this.schedTimer !== null) this.stopRotation()

    const now = ctx.currentTime
    // 从未锚定过（刚 build，还没转过）时 anchorTime 仍是 0，此时用静态的 angle 起算，
    // 否则 `rate × 上下文已运行秒数` 会给出一个莫名其妙的起始方位
    const liveAngle = this.anchorTime === 0 ? this.angle : this.angleAt(now)
    this.anchorTime = now
    // 环绕：声像从「中置」重新起摆（swingPhase 已在 setSpatial 里重置为 0）
    this.anchorSwing = this.spatialMode === 'surround' ? this.swingPhase : this.swingAt(now)
    this.anchorAngle = this.spatialMode === 'surround' ? 0 : liveAngle
    this.schedUntil = now + 0.03
    this.scheduleChunk(this.schedUntil)
    this.schedTimer = setInterval(() => this.refill(), SPATIAL_CHECK_MS)
  }

  private stopRotation(): void {
    const ctx = this.ctx
    // 先冻结相位：停止期间的「时间」不该被算进旋转，重新开启时应从停下的位置继续
    if (ctx) this.reanchor(ctx.currentTime)
    if (this.schedTimer !== null) {
      clearInterval(this.schedTimer)
      this.schedTimer = null
    }
    this.schedUntil = 0
  }

  /** 写入声源位置（兼容新旧 Panner API）。仅用于「静态方位」场景（降级/减弱动效） */
  private placePanner(now: number): void {
    if (!this.panner) return
    const pt = orbitPoint(this.spatialMode, this.angle, this.radius)
    const p = this.panner as PositionalPanner
    if (p.positionX && p.positionZ) {
      p.positionX.setTargetAtTime(pt.x, now, 0.06)
      if (p.positionY) p.positionY.setTargetAtTime(pt.y, now, 0.06)
      p.positionZ.setTargetAtTime(pt.z, now, 0.06)
    } else {
      p.setPosition(pt.x, pt.y, pt.z)
    }
  }
}

export const fxChain = new FxChain()
