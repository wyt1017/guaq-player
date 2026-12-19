import type { ReactNode } from 'react'

interface PageHeaderProps {
  /** 眉题（英文小字，如 NOW PLAYING），位于标题上方 */
  eyebrow?: ReactNode
  /** 标题左侧的小图标（可选；新版页面默认不传，保留兼容） */
  icon?: ReactNode
  title: ReactNode
  /** 标题下方一行说明 */
  subtitle?: ReactNode
  /** 标题右侧的轻量元信息（日期、批次、数量） */
  meta?: ReactNode
  /** 右侧动作区（按钮组、分段页签） */
  actions?: ReactNode
  /** 返回按钮等前置控件 */
  back?: ReactNode
  className?: string
}

/**
 * 页面头（全部一级页面共用）。
 *
 * 结构：眉题 + 标题 + 副标题 + 右侧操作。标题层级统一交给结构令牌，
 * 页面只传文案与动作，不再各自拼一套 header 样式。
 */
export default function PageHeader({
  eyebrow,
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
      <div className="ui-page-head-main">
        {back}
        <div className="ui-page-head-left">
          {eyebrow && <span className="ui-page-eyebrow">{eyebrow}</span>}
          <div className="ui-page-head-row">
            <h1 className="ui-page-title">
              {icon && <span className="ui-page-icon">{icon}</span>}
              {title}
            </h1>
            {meta && <div className="ui-page-meta">{meta}</div>}
          </div>
          {subtitle && <p className="ui-page-sub">{subtitle}</p>}
        </div>
        {actions && <div className="ui-page-actions">{actions}</div>}
      </div>
    </header>
  )
}
