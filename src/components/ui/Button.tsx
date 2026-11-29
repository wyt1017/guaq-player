import type { ButtonHTMLAttributes, ReactNode } from 'react'

type Variant = 'primary' | 'secondary' | 'ghost' | 'danger'
type Size = 'sm' | 'md' | 'lg'

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant
  size?: Size
  /** 左侧图标 */
  icon?: ReactNode
}

/**
 * 统一按钮：4 种语义 × 3 档高度。
 * 替代 `.account-btn` / `.appearance-btn` / `.cache-release-btn` / `.fx-btn` 等
 * 各写一套的私有按钮；按下/禁用/焦点状态都在 ui.css 里只定义一次。
 */
export default function Button({
  variant = 'secondary',
  size = 'md',
  icon,
  className,
  children,
  type = 'button',
  ...rest
}: ButtonProps) {
  return (
    <button
      type={type}
      className={`ui-btn ui-btn-${variant} ui-btn-${size}${className ? ` ${className}` : ''}`}
      {...rest}
    >
      {icon && <span className="ui-btn-icon">{icon}</span>}
      {children && <span>{children}</span>}
    </button>
  )
}
