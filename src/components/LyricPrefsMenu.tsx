import { useEffect, useRef, useState } from 'react'
import { Captions, X } from 'lucide-react'
import LyricStyleControls from './settings/LyricStyleControls'

interface Props {
  prefs: GuaqLyricPrefs
  /** 修改偏好（写 localStorage + 同步主进程浮窗，见 useLyricPrefs） */
  onApply: (patch: Partial<GuaqLyricPrefs>) => void
}

/**
 * 桌面歌词设置浮层：
 * 触发按钮左键切显隐桌面歌词、右键/菜单键弹出样式面板（锁定、单双行、字号、配色）。
 *
 * 表单已抽到 LyricStyleControls，设置页「桌面歌词」用的是同一份组件；
 * 这里只保留浮层外壳与开合逻辑。
 *
 * 关闭方式：点击菜单外部、按 Esc、或点标题栏关闭按钮。
 * **不用 position:fixed 遮罩层**：本组件位于 .np-controls 内，而它是 .glass
 * （带 backdrop-filter），按规范会成为 fixed 定位后代的**包含块**——遮罩会被
 * 压缩到控制条内部（实测 739×160 而非整个视口），点窗口其它地方根本落不到它上面，
 * 菜单关不掉。改用 window 级 mousedown 监听（同 PlaylistMenu / LikesPage）。
 */
export default function LyricPrefsMenu({ prefs, onApply }: Props) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    // mousedown 而非 click：click 需在同一元素上完成按下+抬起，
    // 拖拽/选中文本后松开不会触发，菜单会赖着不走。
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
    <div className="np-lyric-btn" ref={rootRef}>
      <button
        type="button"
        className="icon-btn ghost"
        title="桌面歌词 (L) · 右键设置"
        aria-label="切换桌面歌词（右键可设置样式）"
        onClick={() => window.guaq?.lyricToggle()}
        onContextMenu={(e) => {
          e.preventDefault()
          setOpen((v) => !v)
        }}
        onKeyDown={(e) => {
          // 键盘入口：菜单键 或 Shift+F10，等价于右键打开设置菜单
          if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
            e.preventDefault()
            setOpen((v) => !v)
          }
        }}
      >
        <Captions size={17} strokeWidth={2} />
      </button>

      {open && (
        <div
          className="lyric-menu glass-soft"
          role="dialog"
          aria-label="桌面歌词设置"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="lyric-menu-head">
            <span>桌面歌词设置</span>
            <button
              type="button"
              className="icon-btn ghost"
              aria-label="关闭"
              onClick={() => setOpen(false)}
            >
              <X size={14} />
            </button>
          </div>

          <LyricStyleControls prefs={prefs} onApply={onApply} />
        </div>
      )}
    </div>
  )
}
