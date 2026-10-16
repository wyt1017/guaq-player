import { useEffect, useRef, useState } from 'react'
import { Palette, X } from 'lucide-react'
import {
  BG_MODE_META,
  LYRIC_THEME_META,
  type BgMode,
  type LyricTheme,
} from '../hooks/useAppearance'

interface Props {
  lyricTheme: LyricTheme
  bgMode: BgMode
  onLyricTheme: (v: LyricTheme) => void
  onBgMode: (v: BgMode) => void
}

/**
 * 外观设置：歌词主题 + 背景模式。
 *
 * 交互与 LyricPrefsMenu 保持一致（左键开合、Esc 关闭、点击外部关闭），
 * 但**不复用**那个组件：那个是桌面歌词浮窗的样式设置（字号/配色/锁定，
 * 需经 IPC 下发），这里是主窗口内的观感，两者受众与副作用完全不同。
 *
 * 关闭走 window 级 mousedown + Esc，**不用 fixed 遮罩**：本组件在 .np-controls
 * （.glass，带 backdrop-filter）内，该祖先会成为 fixed 后代的包含块，遮罩被压缩
 * 到控制条内部，点窗口其它地方关不掉。详见 LyricPrefsMenu 的注释。
 */
export default function AppearanceMenu({ lyricTheme, bgMode, onLyricTheme, onBgMode }: Props) {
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

          {/* 歌词主题 */}
          <div className="lyric-field">
            <label>歌词主题</label>
            <div className="lyric-btnrow wrap">
              {LYRIC_THEME_META.map((t) => (
                <button
                  key={t.key}
                  type="button"
                  className={`seg${lyricTheme === t.key ? ' on' : ''}`}
                  aria-pressed={lyricTheme === t.key}
                  title={t.hint}
                  onClick={() => onLyricTheme(t.key)}
                >
                  {t.label}
                </button>
              ))}
            </div>
          </div>

          {/* 背景模式 */}
          <div className="lyric-field">
            <label>背景模式</label>
            <div className="lyric-btnrow wrap">
              {BG_MODE_META.map((b) => (
                <button
                  key={b.key}
                  type="button"
                  className={`seg${bgMode === b.key ? ' on' : ''}`}
                  aria-pressed={bgMode === b.key}
                  title={b.hint}
                  onClick={() => onBgMode(b.key)}
                >
                  {b.label}
                </button>
              ))}
            </div>
          </div>

          <p className="lyric-menu-tip">
            {LYRIC_THEME_META.find((t) => t.key === lyricTheme)?.hint} ·{' '}
            {BG_MODE_META.find((b) => b.key === bgMode)?.hint}
          </p>
        </div>
      )}
    </div>
  )
}
