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

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v))
}

/**
 * 合成混响 impulse（不依赖外部音频文件）：经一阶低通的立体声噪声 + 指数衰减包络。
 * 低通让高频比低频更早衰减，听感更暖、更接近真实房间；两通道系数略不同以形成空间感。
 */
function makeImpulse(ctx: AudioContext, decaySec: number): AudioBuffer {
  const rate = ctx.sampleRate
  const len = Math.max(1, Math.floor(rate * decaySec))
  const buf = ctx.createBuffer(2, len, rate)
  for (let ch = 0; ch < 2; ch++) {
    const data = buf.getChannelData(ch)
    let lp = 0
    const lpCoef = 0.42 + ch * 0.06
    for (let i = 0; i < len; i++) {
      const t = i / len
      const white = Math.random() * 2 - 1
      lp = lp + lpCoef * (white - lp)
      data[i] = lp * Math.pow(1 - t, 2.2)
    }
  }
  return buf
}

/** 带 positionX/positionZ 新 AudioParam 的 PannerNode 形态（旧浏览器用 setPosition 兜底） */
type PositionalPanner = PannerNode & {
  positionX?: AudioParam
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
  // 「环绕」模式的摆动相位（绕整圈用 angle，左右扫用 phase，两者互斥）
  private swingPhase = 0
  private rafId: number | null = null
  private lastTs: number | null = null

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

      // ── 空间：直通 gain 与 HRTF panner 都从 revJoin 取信号，panner 默认不接 limiter ──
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
      this.revJoin.connect(this.spatialBypass)
      this.revJoin.connect(this.panner)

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
      this.spatialBypass.connect(this.limiter)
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
    this.eqFilters = []
    this.bassFilter = null
    this.convolver = null
    this.revDry = null
    this.revWet = null
    this.revJoin = null
    this.panner = null
    this.spatialBypass = null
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
    this.bassFilter.gain.setTargetAtTime(
      a * BASS_GAIN_MAX,
      this.ctx.currentTime,
      0.02,
    )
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

  setSpatial(mode: SpatialMode, rate: number, reducedMotion: boolean): void {
    if (!this.ctx || !this.panner || !this.spatialBypass || !this.limiter) return
    this.spatialMode = mode
    this.spatialRate = clamp(rate, SPATIAL_RATE_MIN, SPATIAL_RATE_MAX)
    // 半径统一取 1：distanceModel='inverse' 但 rolloffFactor=0（距离衰减已关），
    // 半径只改变 x/z 坐标、不改变方位角，对 HRTF 输出没有可闻影响 ——
    // 之前 rotate=0.9 / 其它=1.2 的差别纯属装饰，已去掉。
    this.radius = 1
    // 每次切到「环绕」都从左中位重新起摆，避免沿用上次的相位导致开场就在极左/极右
    if (mode === 'surround') this.swingPhase = 0

    if (mode === 'off') {
      this.stopRotation()
      this.spatialBypass.gain.setTargetAtTime(1, this.ctx.currentTime, 0.02)
      try {
        this.panner.disconnect(this.limiter)
      } catch {
        /* ignore */
      }
      return
    }

    // 启用：旁路衰减、panner 接入 limiter
    this.spatialBypass.gain.setTargetAtTime(0, this.ctx.currentTime, 0.02)
    try {
      this.panner.connect(this.limiter)
    } catch {
      /* 已连接 */
    }
    if (reducedMotion) {
      // 尊重 prefers-reduced-motion：不旋转，固定在一个宽位，仍保留 HRTF 宽声场
      this.stopRotation()
      this.angle = Math.PI / 3
      this.placePanner(this.ctx.currentTime)
    } else {
      this.startRotation()
    }
  }

  /**
   * 只改角速度，其它状态不动。旋转中即时生效：tick 每帧读 this.spatialRate，
   * 不需要重启 rAF（重启会重置相位，拖动滑块时听感会一跳一跳）。
   */
  setSpatialRate(rate: number): void {
    this.spatialRate = clamp(rate, SPATIAL_RATE_MIN, SPATIAL_RATE_MAX)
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

  // ── 旋转驱动（rAF 直接写 AudioParam，不进 React） ──

  private startRotation(): void {
    if (this.rafId !== null) return
    this.lastTs = null
    this.rafId = requestAnimationFrame(this.tick)
  }

  private stopRotation(): void {
    if (this.rafId !== null) cancelAnimationFrame(this.rafId)
    this.rafId = null
    this.lastTs = null
  }

  private tick = (ts: number): void => {
    this.rafId = requestAnimationFrame(this.tick)
    if (!this.ctx) return
    // 基于真实时间差积分，帧率变化不影响旋转速度；上限 50ms 防后台切回时跳变
    const dt = this.lastTs === null ? 0.016 : Math.min(0.05, (ts - this.lastTs) / 1000)
    this.lastTs = ts
    if (this.spatialMode === 'surround') {
      // 环绕：在左右 ±60° 之间来回摆，**不绕整圈**。
      // 绕整圈会经过耳后，HRTF 在身后的定位很模糊，听感是「声音忽然跑到脑后」；
      // 左右扫动更像声场在耳边掠过，也正是「环绕」这个词给人的预期。
      this.swingPhase += this.spatialRate * dt
      this.angle = Math.sin(this.swingPhase) * (Math.PI / 3)
    } else {
      const dir = this.spatialMode === 'reverse' ? -1 : 1
      this.angle += dir * this.spatialRate * dt
    }
    this.placePanner(this.ctx.currentTime)
  }

  /** 写入声源位置（兼容新旧 Panner API） */
  private placePanner(now: number): void {
    if (!this.panner) return
    const x = Math.cos(this.angle) * this.radius
    const z = Math.sin(this.angle) * this.radius
    const p = this.panner as PositionalPanner
    if (p.positionX && p.positionZ) {
      p.positionX.setTargetAtTime(x, now, 0.06)
      p.positionZ.setTargetAtTime(z, now, 0.06)
    } else {
      p.setPosition(x, 0, z)
    }
  }
}

export const fxChain = new FxChain()
