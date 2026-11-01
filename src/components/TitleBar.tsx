import {
  BarChart3,
  Disc3,
  Heart,
  ListMusic,
  Minus,
  Search,
  SkipBack,
  SkipForward,
  Sparkles,
  Square,
  Trophy,
  X,
} from 'lucide-react'
import { formatTime, usePlayer } from '../hooks/usePlayer'

/**
 * 视图。`particle` 是「正在播放」的子模式（粒子空间），不是一级导航 ——
 * TABS 里不列它，高亮时按 now 处理（见 activeView）。
 */
export type View = 'now' | 'daily' | 'search' | 'rank' | 'queue' | 'likes' | 'stats' | 'particle'

interface TitleBarProps {
  view: View
  onView: (v: View) => void
  /**
   * 门禁模式：未登录时只保留品牌与窗口控件。
   * 必须保留这个头部 —— 它带着最小化/关闭按钮，门禁若连它一起盖住，
   * 用户就只剩任务管理器一条路可走。
   */
  gate?: boolean
}

const TABS: { key: View; label: string; Icon: typeof Disc3 }[] = [
  { key: 'now', label: '正在播放', Icon: Disc3 },
  { key: 'daily', label: '日推', Icon: Sparkles },
  { key: 'search', label: '搜索', Icon: Search },
  { key: 'rank', label: '排行', Icon: Trophy },
  { key: 'queue', label: '队列', Icon: ListMusic },
  { key: 'likes', label: '收藏', Icon: Heart },
  { key: 'stats', label: '统计', Icon: BarChart3 },
]

/** 沉浸式标题栏：品牌字 + 视图切换 + 迷你播放信息 + 窗口控件 */
export default function TitleBar({ view, onView, gate = false }: TitleBarProps) {
  // 粒子空间是播放页的子模式：高亮「正在播放」，而不是一个都不高亮
  const activeView: View = view === 'particle' ? 'now' : view
  const { currentSong, playing, loadingUrlId, queue, favorites, next, prev } = usePlayer()
  const guaq = typeof window !== 'undefined' ? window.guaq : undefined

  return (
    <header className="titlebar">
      <div className="titlebar-brand">
        <span className="brand-mark" aria-hidden="true" />
        <span className="brand-name">GUAQ</span>
      </div>

      {!gate && (
        <nav className="titlebar-tabs" aria-label="主视图">
          {TABS.map(({ key, label, Icon }) => (
            <button
              key={key}
              type="button"
              className={`tab glass-soft${activeView === key ? ' on' : ''}`}
              aria-current={activeView === key ? 'page' : undefined}
              // 窄窗口下 CSS 会隐藏文字标签只留图标，故显式给出可访问名
              aria-label={label}
              title={label}
              onClick={() => onView(key)}
            >
              <Icon size={14} strokeWidth={2} />
              <span className="tab-label">{label}</span>
              {key === 'queue' && queue.length > 0 && <i className="tab-count">{queue.length}</i>}
              {key === 'likes' && favorites.length > 0 && (
                <i className="tab-count">{favorites.length}</i>
              )}
            </button>
          ))}
        </nav>
      )}

      {!gate && (
        <div className="titlebar-now">
          {currentSong ? (
            <>
              <div className="np-switch">
                <button
                  type="button"
                  className="icon-btn ghost"
                  title="上一曲"
                  aria-label="上一曲"
                  onClick={() => prev()}
                >
                  <SkipBack size={15} strokeWidth={2} fill="currentColor" />
                </button>
                <button
                  type="button"
                  className="icon-btn ghost"
                  title="下一曲"
                  aria-label="下一曲"
                  onClick={() => next()}
                >
                  <SkipForward size={15} strokeWidth={2} fill="currentColor" />
                </button>
              </div>
              <span className={`eq-dot${playing ? ' playing' : ''}`} aria-hidden="true">
                <i />
                <i />
                <i />
              </span>
              <span className="truncate now-text">
                <b>{currentSong.name}</b>
                <em>
                  {currentSong.artists} · {formatTime(currentSong.duration)}
                  {loadingUrlId !== null ? ' · 取源中…' : ''}
                </em>
              </span>
            </>
          ) : (
            <span className="now-text dim">未在播放</span>
          )}
        </div>
      )}

      {guaq?.isDesktop && (
        <div className="win-ctrls">
          <button
            type="button"
            title="最小化"
            aria-label="最小化"
            onClick={() => void guaq.minimize()}
          >
            <Minus size={15} strokeWidth={1.6} />
          </button>
          <button
            type="button"
            title="最大化"
            aria-label="最大化"
            onClick={() => void guaq.toggleMaximize()}
          >
            <Square size={12} strokeWidth={1.8} />
          </button>
          <button
            type="button"
            className="close"
            title="关闭"
            aria-label="关闭"
            onClick={() => void guaq.close()}
          >
            <X size={16} strokeWidth={1.6} />
          </button>
        </div>
      )}
    </header>
  )
}
