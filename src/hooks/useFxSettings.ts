// 音效偏好 store：模块级状态 + localStorage 持久化 + 命令式驱动 FxChain。
//
// 为什么用模块级 store（而非 useState）：音效设置有多个消费点——FxMenu（编辑）、
// 控制条入口（开关态/高亮）、analyser（build 后需要把当前参数补同步进链）。
// 参照 useLyricPrefs 的 useSyncExternalStore 模式，保证改一处、处处同步。
//
// 与 FxChain 的关系：本模块只存「用户想要的参数」，FxChain 负责把参数落到节点。
// FxChain 尚未 build（音频图未接入）时，syncEngine 直接跳过；analyser 在 build
// 完成后调用 syncFxToEngine() 补一次，保证重启后首歌也能正确生效。
import { useSyncExternalStore } from 'react'
import { fxChain } from '../lib/audio/fxChain'
import { scopedKey } from '../lib/accountScope'
import {
  DEFAULT_SPATIAL_RATE,
  EQ_BAND_COUNT,
  EQ_GAIN_MAX,
  FX_PRESETS,
  SPATIAL_RATE_MAX,
  SPATIAL_RATE_MIN,
  type FxPresetData,
  type FxPresetId,
  type SpatialMode,
} from '../lib/audio/fxPresets'

const FX_SETTINGS_KEY = 'guaq.fxSettings'

export interface FxSettings {
  /** 总开关 */
  enabled: boolean
  /** 当前预设；手动改任意参数后为 'custom' */
  preset: FxPresetId
  /** 10 段 EQ 增益（dB） */
  eq: number[]
  /** 超重低音 0..1 */
  bass: number
  /** 混响湿声 0..1 */
  reverb: number
  /** 混响尾音时长（秒） */
  reverbDecay: number
  /** 空间音频模式 */
  spatial: SpatialMode
  /** 旋转角速度（弧度/秒） */
  spatialRate: number
}

const PRESET_IDS: FxPresetId[] = ['flat', 'bass', 'threeD', 'vinyl', 'custom']
/**
 * 已被移除的历史预设置：它们与空间区同名，放预设里只会造成「同名两处」的困惑。
 * 读到这些值时转成 'custom' 而不是回退默认——存档里 eq/bass/reverb 都还在，
 * 直接打回 'flat' 会把用户调好的音色一并抹掉。
 */
const REMOVED_PRESETS = new Set(['surround', 'reverse'])

const SPATIAL_MODES: SpatialMode[] = ['off', 'rotate', 'reverse', 'surround']

function defaultSettings(): FxSettings {
  return {
    enabled: false,
    preset: 'flat',
    eq: new Array<number>(EQ_BAND_COUNT).fill(0),
    bass: 0,
    reverb: 0,
    reverbDecay: FX_PRESETS.flat.reverbDecay,
    spatial: 'off',
    spatialRate: DEFAULT_SPATIAL_RATE,
  }
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v)
}

/** EQ 存档必须是长度 10 的数组，逐段夹取到 ±12dB，非法段回退 0 */
function sanitizeEq(v: unknown): number[] {
  const fallback = new Array<number>(EQ_BAND_COUNT).fill(0)
  if (!Array.isArray(v) || v.length !== EQ_BAND_COUNT) return fallback
  return v.map((x) => (isFiniteNumber(x) ? Math.max(-EQ_GAIN_MAX, Math.min(EQ_GAIN_MAX, x)) : 0))
}

/** 从 localStorage 读取，逐字段校验：脏值/未来版本结构一律退回默认，避免污染音频图 */
function loadSettings(): FxSettings {
  const d = defaultSettings()
  try {
    const raw = localStorage.getItem(scopedKey(FX_SETTINGS_KEY))
    if (!raw) return d
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return d
    const o = parsed as Record<string, unknown>
    const rawPreset = typeof o.preset === 'string' ? o.preset : ''
    const preset: FxPresetId = REMOVED_PRESETS.has(rawPreset)
      ? 'custom'
      : PRESET_IDS.includes(rawPreset as FxPresetId)
        ? (rawPreset as FxPresetId)
        : d.preset
    return {
      enabled: typeof o.enabled === 'boolean' ? o.enabled : d.enabled,
      preset,
      eq: sanitizeEq(o.eq),
      bass: isFiniteNumber(o.bass) ? Math.max(0, Math.min(1, o.bass)) : d.bass,
      reverb: isFiniteNumber(o.reverb) ? Math.max(0, Math.min(1, o.reverb)) : d.reverb,
      reverbDecay: isFiniteNumber(o.reverbDecay) ? o.reverbDecay : d.reverbDecay,
      spatial: SPATIAL_MODES.includes(o.spatial as SpatialMode)
        ? (o.spatial as SpatialMode)
        : d.spatial,
      spatialRate: isFiniteNumber(o.spatialRate) ? o.spatialRate : d.spatialRate,
    }
  } catch {
    return d
  }
}

function prefersReducedMotion(): boolean {
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches
  } catch {
    return false
  }
}

function toPresetData(s: FxSettings): FxPresetData {
  return {
    eq: s.eq,
    bass: s.bass,
    reverb: s.reverb,
    reverbDecay: s.reverbDecay,
    spatial: s.spatial,
    spatialRate: s.spatialRate,
  }
}

// ── 模块级状态 ──
let settings: FxSettings = loadSettings()
/**
 * 效果链可用态（已接入且未降级）。
 *
 * 为什么单独存一份而不是每次读 fxChain.healthy：build 发生在 analyser 里（首曲播放时），
 * 与 settings 变更无关。若 UI 直接读 getter，只有「恰好因别的原因重渲染」时才能看到
 * 翻转 —— 用户播完第一首歌、按钮还是灰的、点不动。所以它必须是可订阅状态，
 * 由 syncFxToEngine（build 后的唯一回调点）负责置位并 emit。
 */
let fxAvailable = fxChain.healthy
const listeners = new Set<() => void>()

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function emit(): void {
  listeners.forEach((l) => l())
}

function persist(next: FxSettings): void {
  try {
    localStorage.setItem(scopedKey(FX_SETTINGS_KEY), JSON.stringify(next))
  } catch {
    /* 隐私模式等忽略，仅保留内存态 */
  }
}

/**
 * 把当前设置同步给 FxChain。FxChain 未 build 时跳过（build 后由 syncFxToEngine 补）。
 * 总开关关闭时，向链下发 flat 让其回到直通（旋转停止、panner 断开），用户保存的
 * 参数不动，下次打开仍在。
 */
function syncEngine(): void {
  if (!fxChain.isBuilt) return
  const reduced = prefersReducedMotion()
  // 关闭 = 真旁路：信号完全绕开 EQ、混响、panner 与 limiter。
  // 只把参数置零是不够的——那仍然要过 10 个滤波器和一个压缩器，音色会被染色。
  fxChain.setBypass(!settings.enabled)
  if (!settings.enabled) fxChain.applyPreset(FX_PRESETS.flat, reduced)
  else fxChain.applyPreset(toPresetData(settings), reduced)
}

/**
 * analyser 在 FxChain build 完成后调用，把存档参数补同步进新建的链。
 *
 * 同时把「可用态」翻给 UI：这是 build 之后唯一会经过本模块的时机，
 * 在这里置位可避免 FxMenu 入口长期停在 disabled。（内部用 healthy 而非
 * isBuilt，降级态要显示成不可用，而不是假装已开启。）
 */
export function syncFxToEngine(): void {
  const avail = fxChain.healthy
  if (avail !== fxAvailable) {
    fxAvailable = avail
    emit()
  }
  syncEngine()
}

function commit(next: FxSettings, sync = true): void {
  settings = next
  persist(next)
  // 只改「环绕速度」时不整链重下发：syncEngine 会 applyPreset 整组参数，
  // 每次都重设空间模式，拖动滑块时会反复 start/stop 旋转，听感一跳一跳。
  if (sync) syncEngine()
  emit()
}

/** 恢复默认音效（关闭总开关、EQ 归零、空间关闭）。设置页「恢复默认」调用。 */
export function resetFxSettings(): void {
  commit(defaultSettings())
}

// ── 动作（模块级纯函数，不依赖组件实例） ──

export function setFxEnabled(enabled: boolean): void {
  commit({ ...settings, enabled })
}

/**
 * 应用预设。点「原音」= 关闭总开关回到直通；点其它预设 = 复制参数并自动开启，
 * 让用户无需再单独拨总开关就能听到效果。
 *
 * 空间只在预设**显式声明**时才被覆盖（3D 丽音 / 环绕 / 反向旋转 / 原音）；
 * 纯音色预设（超重低音、黑胶唱片）不声明 spatial，因此保留用户当前的空间选择。
 * 这就是「预设 × 空间」能自由组合的关键：换个音色不会顺手把 3D 旋转关掉。
 */
export function applyFxPreset(id: Exclude<FxPresetId, 'custom'>): void {
  if (id === 'flat') {
    commit({ ...defaultSettings(), enabled: false })
    return
  }
  const p = FX_PRESETS[id]
  commit({
    enabled: true,
    preset: id,
    eq: [...p.eq],
    bass: p.bass,
    reverb: p.reverb,
    reverbDecay: p.reverbDecay,
    spatial: p.spatial ?? settings.spatial,
    spatialRate: p.spatialRate ?? settings.spatialRate,
  })
}

/** 手动调某段 EQ：标记为自定义，不改变总开关 */
export function setFxEqBand(index: number, db: number): void {
  if (index < 0 || index >= EQ_BAND_COUNT) return
  const eq = settings.eq.map((v, i) =>
    i === index ? Math.max(-EQ_GAIN_MAX, Math.min(EQ_GAIN_MAX, db)) : v,
  )
  commit({ ...settings, preset: 'custom', eq })
}

/** 手动调超重低音 */
export function setFxBass(amount: number): void {
  commit({ ...settings, preset: 'custom', bass: Math.max(0, Math.min(1, amount)) })
}

/** 手动调混响（湿声比例）；尾音时长沿用当前值 */
export function setFxReverb(wet: number): void {
  commit({ ...settings, preset: 'custom', reverb: Math.max(0, Math.min(1, wet)) })
}

/**
 * 手动切换空间模式。
 *
 * **不动 preset 标签**：preset 现在的语义是「音色来源」，空间是独立维度。
 * 早先这里无脑写 `preset:'custom'`，导致「黑胶唱片 + 3D 旋转」这种合法组合
 * 显示成「自定义」——六个预设按钮全灭，用户以为音色被取消了（其实参数都还在），
 * 进而怀疑「预设和空间不能同时用」。保留标签后两个按钮可以同时高亮。
 *
 * 唯一的例外是当前为「原音」：它代表参数全零、什么都没开，此时叠加空间若还挂着
 * 「原音」标签就自相矛盾，故落 custom。
 *
 * 开启空间时顺手打开总开关：空间按钮不受 disabled 约束（关闭态也能点），
 * 若不开总开关，按钮亮着却没声音，看起来像功能坏了。反过来「关闭空间」
 * 不应该把音效重新打开。
 */
export function setFxSpatial(mode: SpatialMode): void {
  // 速度**沿用用户上次的设定**（不再重置成默认值）：既然速度可调，把「9 秒/圈」
  // 调成「3 秒/圈」的人，关掉空间再打开不该被悄悄打回默认。
  commit({
    ...settings,
    enabled: mode === 'off' ? settings.enabled : true,
    preset: settings.preset === 'flat' ? 'custom' : settings.preset,
    spatial: mode,
  })
}

/**
 * 调环绕/旋转速度（弧度/秒）。
 *
 * 属于空间维度，同样不动 preset 标签。走「不重下发」的快路径：只在链上改角速度，
 * 旋转相位连续，滑块拖起来是平滑变速而不是一跳一跳。
 */
export function setFxSpatialRate(rate: number): void {
  const r = Math.max(SPATIAL_RATE_MIN, Math.min(SPATIAL_RATE_MAX, rate))
  if (r === settings.spatialRate) return
  commit({ ...settings, spatialRate: r }, false)
  fxChain.setSpatialRate(r)
}

/**
 * 音效偏好 hook。
 * fx = 当前设置快照；available = 效果链是否已 build（Web 跨域不进图时为 false，
 * 菜单据此禁用并提示）。
 */
export function useFxSettings() {
  const fx = useSyncExternalStore(subscribe, () => settings)
  // 单独订阅可用态：它与 settings 互不相关（前者由 build 决定，后者由用户操作决定），
  // 合并成一个 snapshot 对象会逼着每次调参数都重建对象引用，白白多渲染一轮。
  const available = useSyncExternalStore(subscribe, () => fxAvailable)
  return {
    fx,
    available,
    setFxEnabled,
    applyFxPreset,
    setFxEqBand,
    setFxBass,
    setFxReverb,
    setFxSpatial,
    setFxSpatialRate,
  }
}
