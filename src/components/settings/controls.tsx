import type { ReactNode } from 'react'
import Card from '../ui/Card'
import Toggle from '../ui/Toggle'
import UISettingRow from '../ui/SettingRow'

/**
 * 设置页基础控件。
 *
 * 这些组件只负责「排版 + 可访问语义」，不持有任何业务状态；
 * 设置页与播放页浮层共用同一套视觉，底层已收敛到 ui/ 基础件。
 */

interface SettingsCardProps {
  title: string
  /** 标题下方的一行说明，讲清「改这里会影响什么」 */
  desc?: string
  icon?: ReactNode
  children: ReactNode
  /** 卡片底部操作区（恢复默认等），右对齐 */
  foot?: ReactNode
}

/** 设置分组卡片：标题 + 说明 + 内容 + 可选底部操作 */
export function SettingsCard({ title, desc, icon, children, foot }: SettingsCardProps) {
  return (
    <Card
      className="settings-card"
      title={
        <>
          {icon}
          {title}
        </>
      }
      desc={desc}
    >
      <div className="settings-card-body">{children}</div>
      {foot && <footer className="settings-card-foot">{foot}</footer>}
    </Card>
  )
}

interface SettingRowProps {
  label: string
  desc?: string
  children: ReactNode
}

/** 一行设置：左侧标题/说明，右侧控件 */
export function SettingRow({ label, desc, children }: SettingRowProps) {
  return (
    <UISettingRow label={label} desc={desc}>
      {children}
    </UISettingRow>
  )
}

interface SwitchProps {
  checked: boolean
  onChange: (next: boolean) => void
  /** 读屏器名称；视觉上已有左侧行标题时也必须给 */
  label: string
  disabled?: boolean
}

/** 开关：底层由 ui/Toggle 统一实现。 */
export function Switch({ checked, onChange, label, disabled }: SwitchProps) {
  return <Toggle checked={checked} onChange={onChange} label={label} disabled={disabled} />
}
