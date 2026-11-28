import type { ReactNode } from 'react'

/**
 * 设置页基础控件。
 *
 * 这些组件只负责「排版 + 可访问语义」，不持有任何业务状态：
 * 设置页与播放页浮层共用同一套视觉，避免两处各自长出一套开关/行样式。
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
    <section className="settings-card glass-soft">
      <header className="settings-card-head">
        <h2 className="settings-card-title">
          {icon}
          {title}
        </h2>
        {desc && <p className="settings-card-desc">{desc}</p>}
      </header>
      <div className="settings-card-body">{children}</div>
      {foot && <footer className="settings-card-foot">{foot}</footer>}
    </section>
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
    <div className="set-row">
      <div className="set-main">
        <b>{label}</b>
        {desc && <em>{desc}</em>}
      </div>
      <div className="set-control">{children}</div>
    </div>
  )
}

interface SwitchProps {
  checked: boolean
  onChange: (next: boolean) => void
  /** 读屏器名称；视觉上已有左侧行标题时也必须给 */
  label: string
  disabled?: boolean
}

/**
 * 开关。用 role="switch" 而不是 checkbox：
 * 读屏器会直接播报「开/关」，与设置页的语义一致。
 */
export function Switch({ checked, onChange, label, disabled }: SwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className={`switch${checked ? ' on' : ''}`}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    >
      <i />
    </button>
  )
}
