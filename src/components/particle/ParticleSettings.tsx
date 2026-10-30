import { QUALITY_META, type ParticlePrefs } from '../../hooks/useParticlePrefs'

interface Props {
  prefs: ParticlePrefs
  onChange: (patch: Partial<ParticlePrefs>) => void
}

/** 一行「标签 + 滑杆 + 数值」 */
function Slider({
  label,
  value,
  onChange,
}: {
  label: string
  value: number
  onChange: (v: number) => void
}) {
  return (
    <div className="ps-row">
      <label>{label}</label>
      <input
        type="range"
        min={0}
        max={1.5}
        step={0.05}
        value={value}
        aria-label={label}
        onChange={(e) => onChange(Number(e.target.value))}
      />
      <output>{value.toFixed(2)}×</output>
    </div>
  )
}

/**
 * 粒子空间设置面板。
 *
 * 三个强度都是**相对默认值的倍率**（1.0 = 原样），不是绝对参数 ——
 * 这样将来调默认值时，老用户的偏好不会一起漂移（见 useParticlePrefs 的说明）。
 */
export default function ParticleSettings({ prefs, onChange }: Props) {
  return (
    <div className="ps-settings" role="dialog" aria-label="粒子空间设置">
      <h3>画质</h3>
      <div className="ps-seg">
        {QUALITY_META.map((q) => (
          <button
            key={q.key}
            type="button"
            className={prefs.quality === q.key ? 'on' : ''}
            title={q.hint}
            onClick={() => onChange({ quality: q.key })}
          >
            {q.label}
          </button>
        ))}
      </div>

      <h3>强度</h3>
      <Slider label="水波" value={prefs.waveScale} onChange={(v) => onChange({ waveScale: v })} />
      <Slider label="星空" value={prefs.starScale} onChange={(v) => onChange({ starScale: v })} />
      <Slider label="辉光" value={prefs.bloomScale} onChange={(v) => onChange({ bloomScale: v })} />

      <h3>显示</h3>
      <div className="ps-toggles">
        <button
          type="button"
          className={prefs.showLyrics ? 'on' : ''}
          aria-pressed={prefs.showLyrics}
          onClick={() => onChange({ showLyrics: !prefs.showLyrics })}
        >
          歌词
        </button>
      </div>
    </div>
  )
}
