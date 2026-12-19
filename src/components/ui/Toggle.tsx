interface ToggleProps {
  checked: boolean
  onChange: (next: boolean) => void
  /** 读屏器名称；视觉上已有左侧行标题时也必须给 */
  label: string
  disabled?: boolean
}

/**
 * 开关基础件：用 role="switch"，读屏器直接播报开/关。
 * 视觉与交互状态统一由 `.ui-toggle` 定义，页面不再各自画开关。
 */
export default function Toggle({ checked, onChange, label, disabled }: ToggleProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className={`ui-toggle${checked ? ' on' : ''}`}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    >
      <i />
    </button>
  )
}
