import { useEffect, useRef, useState } from 'react'
import { SlidersHorizontal, X } from 'lucide-react'
import { useFxSettings } from '../hooks/useFxSettings'
import { AUDIO_QUALITY_META, useAudioQuality } from '../hooks/useAudioQuality'
import {
  EQ_FREQS,
  EQ_GAIN_MAX,
  FX_PRESET_META,
  SPATIAL_LABEL,
  SPATIAL_RATE_MAX,
  SPATIAL_RATE_MIN,
  type SpatialMode,
} from '../lib/audio/fxPresets'

// 空间模式的可选项顺序（off 在最前）
const SPATIAL_OPTIONS: SpatialMode[] = ['off', 'rotate', 'reverse', 'surround']

/** 频点紧凑标签：≥1000Hz 显示为 k */
function freqLabel(hz: number): string {
  return hz >= 1000 ? `${hz / 1000}k` : `${hz}`
}

/**
 * 推子当前 dB 值（0 时返回空串）。带符号，半档保留一位小数。
 * 10 段挤在 300px 菜单里，每列只有约 28px，所以字号压到 8px、且只在非 0 时显示——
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
 * 声音设置菜单：音质档位 + 音效（总开关/预设/EQ/重低音/混响/空间）。
 *
 * 「音质」和「音效」是两个独立维度——音质决定取哪份音频文件（128k/320k/FLAC），
 * 音效决定拿到音频之后怎么处理（EQ/混响/空间）。放同一个菜单是因为对用户来说
 * 都是「声音怎么听」，拆两个入口反而难找。
 *
 * 弹层交互与 AppearanceMenu 完全一致（左键开合、Esc、点外部关闭，不用 fixed 遮罩）。
 * 当音频图未接入（available=false，如 Web 跨域直链）时，音效区禁用并在面板内
 * 说明，而不是假装生效；音质档位不受影响（它只改请求参数，任何环境都有效）。
 */
export default function FxMenu() {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const { quality, setAudioQuality } = useAudioQuality()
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

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [open])

  const active = available && fx.enabled
  const controlsDisabled = !fx.enabled
  const presetLabel =
    fx.preset === 'custom'
      ? '自定义'
      : (FX_PRESET_META.find((p) => p.id === fx.preset)?.label ?? '自定义')
  const qualityLabel = AUDIO_QUALITY_META.find((q) => q.id === quality)?.label ?? '标准'

  return (
    <div className="fx-btn" ref={rootRef}>
      <button
        type="button"
        className={`icon-btn ghost${active ? ' on' : ''}`}
        // 入口不做 disabled：不可用时也要能点开，否则面板里那段「为什么不可用」
        // 的说明永远没人看得见（写了解释却被按钮挡在门外）。
        title={available ? `声音：音质${qualityLabel} · 音效${presetLabel}` : `音质${qualityLabel} · 音效不可用（未接入音频图）`}
        aria-label="声音设置"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <SlidersHorizontal size={17} strokeWidth={2} />
      </button>

      {open && (
        <div
          className="fx-menu glass-soft"
          role="dialog"
          aria-label="声音设置"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="lyric-menu-head">
            <span>声音</span>
            <button
              type="button"
              className="icon-btn ghost"
              aria-label="关闭"
              onClick={() => setOpen(false)}
            >
              <X size={14} />
            </button>
          </div>

          {/* 音质档位：决定取哪份音频文件（128k / 320k / FLAC），与下方音效互相独立。
              只改请求参数，任何环境（含 Web 预览）都有效，所以放在 available 判断之外。
              改动对**下一首**生效——当前在播的文件已经落地，不重新取源打断播放。 */}
          <div className="lyric-field">
            <label>
              音质 <em className="fx-speed-hint">下一首生效</em>
            </label>
            <div className="lyric-btnrow wrap">
              {AUDIO_QUALITY_META.map((q) => (
                <button
                  key={q.id}
                  type="button"
                  className={`seg${quality === q.id ? ' on' : ''}`}
                  aria-pressed={quality === q.id}
                  title={q.hint}
                  onClick={() => setAudioQuality(q.id)}
                >
                  {q.label}
                </button>
              ))}
            </div>
          </div>

          {!available ? (
            <p className="fx-unavailable">
              音效还没接入音频图：开始播放任意一首歌后会自动建立（首曲接入时挂载）。
              若已在播放仍看到这条提示，说明当前音源没走本地音频图——网页预览下
              的直链播放就是这种情况，桌面端播放本地缓存时可用。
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
                      title={SPATIAL_LABEL[m]}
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
      )}
    </div>
  )
}
