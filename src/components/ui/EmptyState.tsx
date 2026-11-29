import type { ReactNode } from 'react'

interface EmptyStateProps {
  icon?: ReactNode
  title: ReactNode
  desc?: ReactNode
  /** 一个主操作 + 可选次操作 */
  action?: ReactNode
}

/** 统一空态：图标 + 标题 + 一句说明 + 一个下一步动作 */
export default function EmptyState({ icon, title, desc, action }: EmptyStateProps) {
  return (
    <div className="ui-empty">
      {icon && <span className="ui-empty-icon">{icon}</span>}
      <p className="ui-empty-title">{title}</p>
      {desc && <p className="ui-empty-desc">{desc}</p>}
      {action && <div className="ui-empty-action">{action}</div>}
    </div>
  )
}
