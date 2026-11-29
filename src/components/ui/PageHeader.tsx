import type { ReactNode } from 'react'

interface PageHeaderProps {
  /** 标题左侧的小图标（用 lucide，尺寸 18） */
  icon?: ReactNode
  title: ReactNode
  /** 标题下方一行说明，统一 12.5px / text-low */
  subtitle?: ReactNode
  /** 标题右侧的轻量元信息（日期、批次、数量） */
  meta?: ReactNode
  /** 右侧动作区（按钮组） */
  actions?: ReactNode
  /** 返回按钮等前置控件 */
  back?: ReactNode
  className?: string
}

/**
 * 页面头（7 个页面共用）。
 *
 * 统一前：日推 20px/600、统计 19px/600、设置 22px/700、收藏用左栏标题、
 * 搜索没有页头。统一后只保留这一种层级：标题 20px/600 + 副标题 12.5px，
 * 动作区永远靠右、与标题同一基线。
 */
export default function PageHeader({
  icon,
  title,
  subtitle,
  meta,
  actions,
  back,
  className,
}: PageHeaderProps) {
  return (
    <header className={className ? `ui-page-head ${className}` : 'ui-page-head'}>
      <div className="ui-page-head-row">
        {back}
        <h1 className="ui-page-title">
          {icon && <span className="ui-page-icon">{icon}</span>}
          {title}
        </h1>
        {meta && <div className="ui-page-meta">{meta}</div>}
        {actions && <div className="ui-page-actions">{actions}</div>}
      </div>
      {subtitle && <p className="ui-page-sub">{subtitle}</p>}
    </header>
  )
}
