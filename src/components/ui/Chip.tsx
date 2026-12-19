import type { ReactNode } from 'react'

interface ChipProps {
  children: ReactNode
  /** 选中态：强调色描边 + 浅色底 */
  active?: boolean
  icon?: ReactNode
  /** 右侧计数角标（平台命中数等） */
  count?: number
  title?: string
  className?: string
  onClick: () => void
}

/** 胶囊筛选/切换控件：搜索平台筛选、队列模式、歌单标签等共用。 */
export default function Chip({
  children,
  active = false,
  icon,
  count,
  title,
  className,
  onClick,
}: ChipProps) {
  return (
    <button
      type="button"
      className={`ui-chip${active ? ' on' : ''}${className ? ` ${className}` : ''}`}
      aria-pressed={active}
      title={title}
      onClick={onClick}
    >
      {icon && (
        <span className="ui-chip-ic" aria-hidden="true">
          {icon}
        </span>
      )}
      <span>{children}</span>
      {typeof count === 'number' && <i className="ui-chip-count">{count}</i>}
    </button>
  )
}
