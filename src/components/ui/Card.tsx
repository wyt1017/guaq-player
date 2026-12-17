import type { HTMLAttributes, ReactNode } from 'react'

interface CardProps extends Omit<HTMLAttributes<HTMLElement>, 'title'> {
  /** 卡片标题（可选）；有标题时自动加头部与分隔线 */
  title?: ReactNode
  /** 标题右侧的说明或动作 */
  actions?: ReactNode
  /** 标题下方说明 */
  desc?: ReactNode
  /** 内边距：默认 16px，紧凑 12px，宽松 20px */
  padding?: 'sm' | 'md' | 'lg'
  className?: string
  children: ReactNode
}

/** 玻璃卡片容器：统一圆角、内边距、标题层级，替代各页私有的 `*.card` */
export default function Card({
  title,
  actions,
  desc,
  padding = 'md',
  className,
  children,
  ...rest
}: CardProps) {
  return (
    <section className={`ui-card ui-card-${padding}${className ? ` ${className}` : ''}`} {...rest}>
      {(title || actions) && (
        <header className="ui-card-head">
          <div className="ui-card-head-text">
            {title && <h2 className="ui-card-title">{title}</h2>}
            {desc && <p className="ui-card-desc">{desc}</p>}
          </div>
          {actions && <div className="ui-card-actions">{actions}</div>}
        </header>
      )}
      {children}
    </section>
  )
}
