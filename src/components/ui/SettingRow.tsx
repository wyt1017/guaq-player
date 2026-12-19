import type { ReactNode } from 'react'

interface SettingRowProps {
  label: ReactNode
  desc?: ReactNode
  children: ReactNode
  className?: string
}

/** 设置项行基础件：左侧标题/说明，右侧控件。 */
export default function SettingRow({ label, desc, children, className }: SettingRowProps) {
  return (
    <div className={`ui-setting-row${className ? ` ${className}` : ''}`}>
      <div className="ui-setting-info">
        <b className="ui-setting-title">{label}</b>
        {desc && <em className="ui-setting-desc">{desc}</em>}
      </div>
      <div className="ui-setting-ctl">{children}</div>
    </div>
  )
}
