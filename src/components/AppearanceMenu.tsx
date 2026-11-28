import { useEffect, useRef, useState } from 'react'
import { Palette, X } from 'lucide-react'
import AppearanceControls, { type AppearanceProps } from './settings/AppearanceControls'

type Props = AppearanceProps

/**
 * 外观设置浮层：歌词主题 + 背景模式 + 自定义背景。
 *
 * 表单已抽到 AppearanceControls，设置页「外观」用的是同一份组件；
 * 这里只保留浮层外壳（开合、定位、关闭方式），避免两处控件各写一套。
 *
 * 关闭走 window 级 mousedown + Esc，**不用 fixed 遮罩**：本组件在 .np-controls
 * （.glass，带 backdrop-filter）内，该祖先会成为 fixed 后代的包含块，遮罩被压缩
 * 到控制条内部，点窗口其它地方关不掉。详见 LyricPrefsMenu 的注释。
 */
export default function AppearanceMenu(props: Props) {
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
      <button
        type="button"
        className="icon-btn ghost"
        title="外观设置"
        aria-label="外观设置"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <Palette size={17} strokeWidth={2} />
      </button>

      {open && (
        <div
          className="lyric-menu glass-soft"
          role="dialog"
          aria-label="外观设置"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="lyric-menu-head">
            <span>外观设置</span>
            <button
              type="button"
              className="icon-btn ghost"
              aria-label="关闭"
              onClick={() => setOpen(false)}
            >
              <X size={14} />
            </button>
          </div>

          <AppearanceControls {...props} />
        </div>
      )}
    </div>
  )
}
