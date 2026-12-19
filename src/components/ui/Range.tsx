import type { CSSProperties } from 'react'

interface RangeProps {
  value: number
  min: number
  max: number
  step?: number
  onChange: (next: number) => void
  label: string
  /** 右侧数值文案（如 60% / 1.5 秒） */
  valueText?: string
  disabled?: boolean
  className?: string
  /** 轨道进度百分比（0~100）；不传时按 value 在 min~max 中推算 */
  fillPercent?: number
}

/** 滑杆基础件：原生 input[type=range] 保证键盘可达，外观走统一令牌。 */
export default function Range({
  value,
  min,
  max,
  step = 1,
  onChange,
  label,
  valueText,
  disabled,
  className,
  fillPercent,
}: RangeProps) {
  const raw = fillPercent ?? (max > min ? ((value - min) / (max - min)) * 100 : 0)
  const pct = Math.min(100, Math.max(0, raw))
  return (
    <span className={`ui-range-field${className ? ` ${className}` : ''}`}>
      <input
        type="range"
        className="ui-range"
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        aria-label={label}
        style={{ '--range-fill': `${pct}%` } as CSSProperties}
        onChange={(e) => onChange(Number(e.target.value))}
      />
      {valueText !== undefined && <span className="ui-range-val">{valueText}</span>}
    </span>
  )
}
