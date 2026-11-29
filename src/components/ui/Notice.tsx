import type { ReactNode } from 'react'

type Tone = 'info' | 'success' | 'warn' | 'error'

interface NoticeProps {
  tone?: Tone
  /** 左侧图标 */
  icon?: ReactNode
  children: ReactNode
  /** 右侧动作（如「重试」「去设置」） */
  action?: ReactNode
  /** 错误用 alert，其余用 status */
  className?: string
}

/** 统一提示条：播放失败、云同步、日推换歌等共用同一套色阶与间距 */
export default function Notice({ tone = 'info', icon, children, action, className }: NoticeProps) {
  return (
    <div
      className={`ui-notice ui-notice-${tone}${className ? ` ${className}` : ''}`}
      role={tone === 'error' ? 'alert' : 'status'}
    >
      {icon && <span className="ui-notice-icon">{icon}</span>}
      <span className="ui-notice-text">{children}</span>
      {action && <span className="ui-notice-action">{action}</span>}
    </div>
  )
}
