import { useEffect, useRef, useState } from 'react'
import { Palette, X } from 'lucide-react'
import AppearanceControls, { type AppearanceProps } from './settings/AppearanceControls'
import IconButton from './ui/IconButton'

type Props = AppearanceProps & {
  /** icon = 圆形图标按钮（底部播放条）；button = 胶囊文字按钮（页头） */
  variant?: 'icon' | 'button'
}

/**
 * 外观设置浮层：歌词主题 + 背景模式 + 自定义背景。
 *
 * 表单已抽到 AppearanceControls，设置页「外观」用的是同一份组件；
 * 这里只保留浮层外壳（开合、定位、关闭方式），避免两处控件各写一套。
 *
 * 关闭走 window 级 mousedown + Esc，**不用 fixed 遮罩**：祖先的 backdrop-filter
 * 会成为 fixed 后代的包含块，遮罩会被压缩到面板内部。
 */
export default function AppearanceMenu(props: Props) {
  const { variant = 'icon', ...controls } = props
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [open])

  return (
    <div className="appearance-btn" ref={rootRef}>
      {variant === 'button' ? (
        <button
          type="button"
          className="ui-btn ui-btn-secondary ui-btn-sm"
          title="外观设置"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <Palette size={15} strokeWidth={2} />
          <span>外观</span>
        </button>
      ) : (
        <IconButton
          label="外观设置"
          title="外观设置"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <Palette size={18} strokeWidth={2} />
        </IconButton>
      )}

      {open && (
        <div
          className="lyric-menu glass-soft"
          role="dialog"
          aria-label="外观设置"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="lyric-menu-head">
            <span>外观设置</span>
            <IconButton label="关闭" size="sm" onClick={() => setOpen(false)}>
              <X size={14} />
            </IconButton>
          </div>

          <AppearanceControls {...controls} />
        </div>
      )}
    </div>
  )
}
