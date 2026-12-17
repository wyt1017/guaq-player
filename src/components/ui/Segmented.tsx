import type { ReactNode } from 'react'

interface SegmentedOption<T extends string> {
  value: T
  label: string
  /** 左侧图标（登录门禁的登录/注册切换等） */
  icon?: ReactNode
  /** 右侧计数角标（搜索平台筛选、日推通道等） */
  count?: number
}

interface SegmentedProps<T extends string> {
  value: T
  options: SegmentedOption<T>[]
  onChange: (value: T) => void
  ariaLabel: string
  className?: string
}

/**
 * 段选控件：搜索页平台筛选、日推通道切换共用。
 * 用 role=tablist + aria-selected，键盘左右键切换由浏览器/上层负责。
 */
export default function Segmented<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
  className,
}: SegmentedProps<T>) {
  return (
    <div
      className={`ui-segmented${className ? ` ${className}` : ''}`}
      role="tablist"
      aria-label={ariaLabel}
    >
      {options.map((opt) => (
        <button
          key={opt.value}
          type="button"
          role="tab"
          aria-selected={value === opt.value}
          className={value === opt.value ? 'on' : undefined}
          onClick={() => onChange(opt.value)}
        >
          {opt.icon}
          {opt.label}
          {typeof opt.count === 'number' && <span className="ui-seg-count">{opt.count}</span>}
        </button>
      ))}
    </div>
  )
}
