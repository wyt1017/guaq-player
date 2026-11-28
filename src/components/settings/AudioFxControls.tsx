import { useFxSettings } from '../../hooks/useFxSettings'
import {
  EQ_FREQS,
  EQ_GAIN_MAX,
  FX_PRESET_META,
  SPATIAL_HINT,
  SPATIAL_LABEL,
  SPATIAL_RATE_MAX,
  SPATIAL_RATE_MIN,
  type SpatialMode,
} from '../../lib/audio/fxPresets'

// 空间模式的可选项顺序（off 在最前）
const SPATIAL_OPTIONS: SpatialMode[] = ['off', 'rotate', 'reverse', 'surround']

/** 频点紧凑标签：≥1000Hz 显示为 k */
function freqLabel(hz: number): string {
  return hz >= 1000 ? `${hz / 1000}k` : `${hz}`
}

/**
 * 推子当前 dB 值（0 时返回空串）。带符号，半档保留一位小数。
 * 10 段挤在窄窗菜单里，每列只有约 28px，所以字号压到 8px、且只在非 0 时显示——
 * 全 0 时整排干净，有增益才冒出数字，避免一屏小字噪声。
 */
function gainLabel(db: number): string {
  if (!db) return ''
  const v = Number.isInteger(db) ? String(db) : db.toFixed(1)
  return db > 0 ? `+${v}` : v
}

/**
 * 角速度 → 人话。弧度/秒对用户没有意义，换成「几秒转完一圈」立刻可判断：
 * 0.7 ≈ 9 秒/圈（默认）、2.5 ≈ 2.5 秒/圈（明显转起来）、0.1 ≈ 63 秒/圈（几乎不动）。
 * 「环绕」是左右摆动而非整圈，单位说成「一来回」才准确。
 */
function speedLabel(rate: number, mode: SpatialMode): string {
  const sec = (2 * Math.PI) / Math.max(0.01, rate)
  return `约 ${sec.toFixed(1)} 秒${mode === 'surround' ? '一来回' : '一圈'}`
}

/**
 * 音效控件：总开关 / 预设 / 10 段 EQ / 低音 / 混响 / 空间音频。
 *
 * 播放页 FxMenu 与设置页「声音效果」共用同一份实现——两处若各写一套，
 * 参数展示与禁用条件迟早分叉（例如一边关了总开关另一边还在允许拖动 EQ）。
 * 音质不在这里：它是「取哪份文件」，由 AudioQualityControls 单独负责。
 */
export default function AudioFxControls() {
  const {
    fx,
    available,
    setFxEnabled,
    applyFxPreset,
    setFxEqBand,
    setFxBass,
    setFxReverb,
    setFxSpatial,
    setFxSpatialRate,
  } = useFxSettings()

  const controlsDisabled = !fx.enabled

  return (
    <div className="fx-controls">
      {!available ? (
        // 这段话原先直接暴露实现细节（「音频图」「首曲接入时挂载」「直链」），
        // 用户读完只知道「音效坏了」。改成：说明前提 + 说明会变成什么 + 例外情况。
        <p className="fx-unavailable">
          音效要等歌曲真正播出声后才能调。先播一首歌，这里会出现均衡器、重低音、
          混响与空间音频；如果已经在播放仍是这句，说明这首歌走的是在线直链
          （网页预览常见），桌面端播放本地缓存时才可用。
        </p>
      ) : (
        <>
          {/* 总开关 */}
          <div className="lyric-field">
            <button
              type="button"
              className={`seg toggle${fx.enabled ? ' on' : ''}`}
              aria-pressed={fx.enabled}
              onClick={() => setFxEnabled(!fx.enabled)}
            >
              {fx.enabled ? '音效已开启' : '音效已关闭'}
            </button>
          </div>

          {/* 预设 */}
          <div className="lyric-field">
            {/* 标签用「一键预设」而不是「音色预设」：这排里既有纯音色（超重低音、
                黑胶唱片），也有自带空间的组合（3D 丽音、环绕、反向旋转），
                按钮 title 里各自标明动不动空间。 */}
            <label>一键预设</label>
            <div className="lyric-btnrow wrap">
              {FX_PRESET_META.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  className={`seg${fx.preset === p.id ? ' on' : ''}`}
                  aria-pressed={fx.preset === p.id}
                  title={p.hint}
                  onClick={() => applyFxPreset(p.id)}
                >
                  {p.label}
                </button>
              ))}
            </div>
          </div>

          {/* 10 段垂直 EQ */}
          <fieldset className="fx-eq" disabled={controlsDisabled}>
            <legend>10 段均衡（dB）</legend>
            <div className="fx-eq-row">
              {EQ_FREQS.map((freq, i) => (
                <div className="fx-eq-col" key={freq}>
                  <span className="fx-eq-val">{gainLabel(fx.eq[i])}</span>
                  <input
                    type="range"
                    min={-EQ_GAIN_MAX}
                    max={EQ_GAIN_MAX}
                    step={0.5}
                    value={fx.eq[i]}
                    title={`${freq}Hz ${gainLabel(fx.eq[i]) || '0'} dB`}
                    aria-label={`${freq} 赫兹均衡`}
                    aria-valuetext={`${fx.eq[i]} 分贝`}
                    onChange={(e) => setFxEqBand(i, Number(e.target.value))}
                  />
                  <span className="fx-eq-freq">{freqLabel(freq)}</span>
                </div>
              ))}
            </div>
          </fieldset>

          {/* 低音 / 混响并排：菜单内容排到第九行后，纵向空间告急，
              两个互不相关的短滑块并排正好省出一整行（约 50px）。 */}
          <div className="fx-sliders-row">
            <div className="lyric-field">
              <label>超重低音 {Math.round(fx.bass * 100)}%</label>
              <input
                type="range"
                min={0}
                max={1}
                step={0.01}
                value={fx.bass}
                aria-label="超重低音"
                disabled={controlsDisabled}
                onChange={(e) => setFxBass(Number(e.target.value))}
              />
            </div>
            <div className="lyric-field">
              <label>混响 {Math.round(fx.reverb * 100)}%</label>
              <input
                type="range"
                min={0}
                max={1}
                step={0.01}
                value={fx.reverb}
                aria-label="混响"
                disabled={controlsDisabled}
                onChange={(e) => setFxReverb(Number(e.target.value))}
              />
            </div>
          </div>

          {/* 空间音频 */}
          <div className="lyric-field">
            <label>空间音频</label>
            <div className="lyric-btnrow wrap">
              {SPATIAL_OPTIONS.map((m) => (
                <button
                  key={m}
                  type="button"
                  className={`seg${fx.spatial === m ? ' on' : ''}`}
                  aria-pressed={fx.spatial === m}
                  title={SPATIAL_HINT[m]}
                  onClick={() => setFxSpatial(m)}
                >
                  {SPATIAL_LABEL[m]}
                </button>
              ))}
            </div>
          </div>

          {/* 环绕速度：只对三种空间模式有意义，关闭时置灰 */}
          <div className="lyric-field">
            <label>
              环绕速度 <em className="fx-speed-hint">{speedLabel(fx.spatialRate, fx.spatial)}</em>
            </label>
            <input
              type="range"
              min={SPATIAL_RATE_MIN}
              max={SPATIAL_RATE_MAX}
              step={0.05}
              value={fx.spatialRate}
              aria-label="环绕速度"
              aria-valuetext={speedLabel(fx.spatialRate, fx.spatial)}
              disabled={controlsDisabled || fx.spatial === 'off'}
              onChange={(e) => setFxSpatialRate(Number(e.target.value))}
            />
          </div>

          {/* 底部一句话说明当前状态。音色与空间是两个独立维度，用 ' · ' 并列表述，
              让「黑胶唱片 + 3D 旋转」这类叠加组合一眼可读，而不是只剩一个标签。 */}
          <p className="lyric-menu-tip">
            {fx.enabled
              ? [
                  fx.preset === 'custom'
                    ? '自定义音色'
                    : (FX_PRESET_META.find((p) => p.id === fx.preset)?.hint ?? ''),
                  fx.spatial !== 'off' ? SPATIAL_LABEL[fx.spatial] : '',
                ]
                  .filter(Boolean)
                  .join(' · ')
              : '关闭时保持原声直通；已调好的参数会保留'}
          </p>
        </>
      )}
    </div>
  )
}
