import type { ReactNode } from 'react'

interface NavItemProps {
  icon: ReactNode
  label: string
  active?: boolean
  badge?: number
  onClick: () => void
  className?: string
  /** 供外壳测量滑动高亮底用的稳定选择器 */
  navKey?: string
  title?: string
}

/**
 * 左侧导航项：只负责结构、可访问语义与角标。
 * 激活高亮底（滑动 pill）由 AppNav 统一绘制，导航项自身不各写一套背景。
 */
export default function NavItem({
  icon,
  label,
  active = false,
  badge,
  onClick,
  className,
  navKey,
  title,
}: NavItemProps) {
  return (
    <button
      type="button"
      className={`app-nav-item${active ? ' on' : ''}${className ? ` ${className}` : ''}`}
      data-nav-key={navKey}
      aria-label={label}
      aria-current={active ? 'page' : undefined}
      title={title ?? label}
      onClick={onClick}
    >
      <span className="app-nav-ic" aria-hidden="true">
        {icon}
      </span>
      <span className="app-nav-text">{label}</span>
      {typeof badge === 'number' && badge > 0 && (
        <span className="app-nav-badge" aria-hidden="true">
          {badge > 999 ? '999+' : badge}
        </span>
      )}
    </button>
  )
}
