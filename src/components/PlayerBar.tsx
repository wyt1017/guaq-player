import { useEffect, useState } from 'react'
import {
  Captions,
  Heart,
  ListMusic,
  ListOrdered,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  Repeat,
  Repeat1,
  Shuffle,
  SkipBack,
  SkipForward,
  Volume1,
  Volume2,
  VolumeX,
} from 'lucide-react'
import { formatTime, keyOf, usePlayer, usePosition } from '../hooks/usePlayer'
import type { PlayMode } from '../hooks/usePlayer'
import { PLAY_MODE_LABEL } from '../lib/playMode'
import CoverThumb from './CoverThumb'
import Scrubber from './Scrubber'
import IconButton from './ui/IconButton'
import type { View } from './View'

const MODE_ICON: Record<PlayMode, typeof ListOrdered> = {
  order: ListOrdered,
  repeat: Repeat,
  shuffle: Shuffle,
  loop: Repeat1,
}

interface PlayerBarProps {
  onView: (v: View) => void
  /** 队列视图是否当前打开：用于队列按钮高亮与再次点击关闭 */
  queueActive: boolean
  onToggleQueue: () => void
}

/**
 * 底部常驻播放条（84px 玻璃条，通栏铺在左导航与主内容区下方）。
 *
 * 控制统一收在这里：正在播放页不再重复整套控制台。左侧封面/曲目/收藏，
 * 中间上一曲/播放/下一曲，右侧模式/桌面歌词/队列/音量/全屏；
 * 进度条贴在播放条上沿横跨整条宽度，不占播控的居中位置。
 *
 * 进度订阅走独立高频通道 `usePosition()`（250ms），不会拖上 App 与其余页面重渲染；
 * 播控动作全部复用 `usePlayer` 的既有入口，不新增播放路径。
 */
export default function PlayerBar({ onView, queueActive, onToggleQueue }: PlayerBarProps) {
  const {
    currentSong,
    playing,
    loadingUrlId,
    duration,
    volume,
    error,
    mode,
    favorites,
    toggle,
    next,
    prev,
    seek,
    setVolume,
    cycleMode,
    toggleFavorite,
  } = usePlayer()
  const position = usePosition()
  const [fullscreen, setFullscreen] = useState(
    () => typeof document !== 'undefined' && !!document.fullscreenElement,
  )
  // 桌面歌词浮窗开关：状态以主进程真实可见性为准（热键/设置页切换也会同步）
  const isDesktop = typeof window !== 'undefined' && !!window.guaq?.isDesktop
  const [lyricOn, setLyricOn] = useState(false)

  useEffect(() => {
    if (!isDesktop || !window.guaq) return
    let alive = true
    void window.guaq
      .lyricGetVisible()
      .then((v) => {
        if (alive) setLyricOn(v)
      })
      .catch(() => {
        /* 读取失败保持关闭展示，按钮仍可点 */
      })
    const off = window.guaq.onLyricVisible((v) => {
      if (alive) setLyricOn(v)
    })
    return () => {
      alive = false
      off()
    }
  }, [isDesktop])

  useEffect(() => {
    const onChange = () => setFullscreen(!!document.fullscreenElement)
    document.addEventListener('fullscreenchange', onChange)
    return () => document.removeEventListener('fullscreenchange', onChange)
  }, [])

  const total = duration || currentSong?.duration || 0
  const progress = total > 0 ? Math.min(1, position / total) : 0
  const loading = loadingUrlId !== null
  // 与旧播放页控制台同一判定：无当前曲、取源中或已有错误时不可拖动进度。
  // 时长未知但曲目存在时仍允许拖动（Scrubber 内部用比例换算，由 seek 兜底）。
  const scrubDisabled = !currentSong || loading || !!error
  const ModeIcon = MODE_ICON[mode]
  const VolumeIcon = volume === 0 ? VolumeX : volume < 0.5 ? Volume1 : Volume2
  const liked = currentSong ? favorites.some((f) => keyOf(f) === keyOf(currentSong)) : false

  const toggleFullscreen = () => {
    try {
      if (document.fullscreenElement) void document.exitFullscreen()
      else void document.documentElement.requestFullscreen()
    } catch {
      /* 某些嵌入环境不允许全屏：静默忽略，不打断播放 */
    }
  }

  return (
    <footer className="player-bar" aria-label="播放控制">
      {/* 进度条贴在播放条顶沿，横跨整条宽度：不再挤在中间三键下方 */}
      <div className="pb-progress">
        <span className="pb-time">{formatTime(position)}</span>
        <Scrubber
          value={progress}
          label="播放进度"
          valueText={`${formatTime(position)} / ${formatTime(total)}`}
          disabled={scrubDisabled}
          onChange={total > 0 ? (v) => seek(v * total) : undefined}
        />
        <span className="pb-time dim">{formatTime(total)}</span>
      </div>

      <div className="pb-left">
        <button
          type="button"
          className="pb-cover-btn"
          title="打开正在播放"
          aria-label="打开正在播放"
          onClick={() => onView('now')}
        >
          <CoverThumb
            cover={currentSong?.cover}
            name={currentSong?.name ?? 'GUAQ'}
            className="pb-cover"
          />
          {playing && (
            <span className="pb-cover-eq" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
          )}
        </button>

        <div className="pb-meta">
          <span className="pb-title" title={currentSong?.name ?? '未在播放'}>
            {currentSong?.name ?? '未在播放'}
          </span>
          <span className="pb-artist" title={currentSong?.artists}>
            {currentSong
              ? `${currentSong.artists}${loading ? ' · 准备音源…' : ''}`
              : '从搜索或推荐里选一首歌'}
          </span>
        </div>

        <IconButton
          label={liked ? '取消收藏' : '收藏'}
          title={liked ? '取消收藏' : '收藏'}
          active={liked}
          disabled={!currentSong}
          className="pb-like"
          onClick={() => currentSong && toggleFavorite(currentSong)}
        >
          <Heart size={18} strokeWidth={2} fill={liked ? 'currentColor' : 'none'} />
        </IconButton>
      </div>

      <div className="pb-center">
        <div className="pb-controls">
          <IconButton label="上一曲" title="上一曲" onClick={() => prev()}>
            <SkipBack size={18} strokeWidth={2} fill="currentColor" />
          </IconButton>
          <button
            type="button"
            className="pb-play"
            title={playing ? '暂停' : '播放'}
            aria-label={playing ? '暂停' : '播放'}
            disabled={!currentSong}
            onClick={() => toggle()}
          >
            {playing ? (
              <Pause size={20} strokeWidth={2} fill="currentColor" />
            ) : (
              <Play size={20} strokeWidth={2} fill="currentColor" />
            )}
          </button>
          <IconButton label="下一曲" title="下一曲" onClick={() => next()}>
            <SkipForward size={18} strokeWidth={2} fill="currentColor" />
          </IconButton>
        </div>
      </div>

      <div className="pb-right">
        <IconButton
          label={`播放模式：${PLAY_MODE_LABEL[mode]}（点击切换）`}
          title={`${PLAY_MODE_LABEL[mode]}（点击切换）`}
          className="pb-mode"
          onClick={() => cycleMode()}
        >
          <ModeIcon size={17} strokeWidth={2} />
        </IconButton>
        {isDesktop && (
          <IconButton
            label={lyricOn ? '关闭桌面歌词' : '桌面歌词'}
            title={lyricOn ? '关闭桌面歌词' : '桌面歌词'}
            active={lyricOn}
            className="pb-desk-lyric"
            onClick={() => window.guaq?.lyricToggle()}
          >
            <Captions size={18} strokeWidth={2} />
          </IconButton>
        )}
        <IconButton
          label={queueActive ? '关闭播放队列' : '播放队列'}
          title={queueActive ? '关闭播放队列' : '播放队列'}
          active={queueActive}
          onClick={onToggleQueue}
        >
          <ListMusic size={18} strokeWidth={2} />
        </IconButton>
        <IconButton
          label={volume === 0 ? '取消静音' : '静音'}
          title={volume === 0 ? '取消静音' : '静音'}
          className="pb-vol-btn"
          onClick={() => setVolume(volume === 0 ? 0.8 : 0)}
        >
          <VolumeIcon size={18} strokeWidth={2} />
        </IconButton>
        <div className="pb-volume">
          <Scrubber
            variant="vol"
            value={volume}
            label="音量"
            valueText={`${Math.round(volume * 100)}%`}
            onChange={setVolume}
          />
        </div>
        <IconButton
          label={fullscreen ? '退出全屏' : '全屏'}
          title={fullscreen ? '退出全屏' : '全屏'}
          onClick={toggleFullscreen}
        >
          {fullscreen ? (
            <Minimize2 size={18} strokeWidth={2} />
          ) : (
            <Maximize2 size={18} strokeWidth={2} />
          )}
        </IconButton>
      </div>
    </footer>
  )
}
