import type { ButtonHTMLAttributes, ReactNode } from 'react'

interface IconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'aria-label'> {
  /** 无障碍名称，必填：图标按钮没有可见文字 */
  label: string
  /** 开启态（收藏、静音等） */
  active?: boolean
  size?: 'sm' | 'md'
  children: ReactNode
}

/** 统一图标按钮：32×32（sm 28×28），active 用 primary 着色 + aria-pressed */
export default function IconButton({
  label,
  active = false,
  size = 'md',
  className,
  children,
  type = 'button',
  ...rest
}: IconButtonProps) {
  return (
    <button
      type={type}
      aria-label={label}
      aria-pressed={active || undefined}
      title={rest.title ?? label}
      className={`ui-icon-btn ui-icon-btn-${size}${active ? ' on' : ''}${className ? ` ${className}` : ''}`}
      {...rest}
    >
      {children}
    </button>
  )
}
