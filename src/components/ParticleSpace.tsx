import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ChevronLeft,
  Heart,
  ListOrdered,
  Pause,
  Play,
  Repeat,
  Repeat1,
  Settings2,
  Shuffle,
  SkipBack,
  SkipForward,
  Volume1,
  Volume2,
  VolumeX,
} from 'lucide-react'
import { formatTime, keyOf, usePlayer, usePosition } from '../hooks/usePlayer'
import { PLAY_MODE_LABEL } from '../lib/playMode'
import type { PlayMode } from '../hooks/usePlayer'
import { useLyricOffset } from '../hooks/useLyricPrefs'
import { useParticlePrefs } from '../hooks/useParticlePrefs'
import { DEFAULT_PARAMS } from '../lib/particle/types'
import Scrubber from './Scrubber'
import ParticleLyrics from './particle/ParticleLyrics'
import ParticleSettings from './particle/ParticleSettings'
import ParticleStage from './particle/ParticleStage'

/** 底部热区高度：鼠标进入这块区域立即显示控制条 */
const HOT_ZONE = 110
/** 离开热区后多久淡出。太短会「一闪一闪」，太长会像赖着不走 */
const HIDE_DELAY = 1500
/** 键盘操作后强制显示多久 */
const KEY_KEEP = 3000

/** 画质档位 → 采样网格。auto 在 M4 接自动调度前先按 high 走 */
const GRID_BY_QUALITY = { auto: 220, high: 220, medium: 176, low: 132 } as const

const MODE_ICON: Record<PlayMode, typeof ListOrdered> = {
  order: ListOrdered,
  repeat: Repeat,
  shuffle: Shuffle,
  loop: Repeat1,
}
// 与 NowPlaying 共用 lib/playMode 的文案真源（列表循环是新档，不能再各写一份）
const MODE_TEXT = PLAY_MODE_LABEL

interface Props {
  onExit: () => void
}

/**
 * 粒子空间视图壳：点云舞台 + 歌词层 + 悬浮胶囊控制条 + 设置面板。
 *
 * 焦点约定：进入时把焦点放到根容器（tabIndex=-1），**不要**自动聚焦返回按钮 ——
 * 按钮聚焦虽然不再让位（快捷键已全改组合键），但把焦点留在容器上更符合「视图已切换」的语义。
 *
 * 状态来源：本组件自己调 usePlayer / usePosition，与 NowPlaying 共享同一份模块级 store，
 * 不需要从 App 逐层透传。
 */
export default function ParticleSpace({ onExit }: Props) {
  const {
    currentSong,
    playing,
    loadingUrlId,
    duration,
    volume,
    lyrics,
    error,
    notice,
    mode,
    toggle,
    next,
    prev,
    seek,
    setVolume,
    cycleMode,
    toggleFavorite,
    favorites,
  } = usePlayer()
  const position = usePosition()
  // 校准偏移按歌曲取（本曲没单独校准过才回退全局值），与页内歌词/桌面浮窗同源
  const lyricOffset = useLyricOffset(currentSong ? keyOf(currentSong) : '')
  const { prefs, update } = useParticlePrefs()

  const [settingsOpen, setSettingsOpen] = useState(false)
  const [capsuleHidden, setCapsuleHidden] = useState(false)

  const rootRef = useRef<HTMLDivElement>(null)
  const lyricsRef = useRef<HTMLDivElement>(null)
  const hideTimer = useRef(0)
  const capsuleHover = useRef(false)
  // 计时器回调里要读最新值，用 ref 避免闭包捕获旧 state。
  // 注意只能在 effect 里同步：渲染期写 ref 会违反 React 的「渲染必须是纯的」约定。
  const settingsOpenRef = useRef(false)
  useEffect(() => {
    settingsOpenRef.current = settingsOpen
  }, [settingsOpen])

  // ── 参数：三个强度是相对默认值的倍率 ──
  const params = useMemo(
    () => ({
      ...DEFAULT_PARAMS,
      waveAmp: DEFAULT_PARAMS.waveAmp * prefs.waveScale,
      starCount: Math.round(DEFAULT_PARAMS.starCount * prefs.starScale),
      bloomStrength: DEFAULT_PARAMS.bloomStrength * prefs.bloomScale,
    }),
    [prefs.waveScale, prefs.starScale, prefs.bloomScale],
  )
  const grid = GRID_BY_QUALITY[prefs.quality]

  const total = duration || currentSong?.duration || 0
  const progress = total > 0 ? Math.min(1, position / total) : 0
  const loading = loadingUrlId !== null
  const liked = currentSong ? favorites.some((f) => keyOf(f) === keyOf(currentSong)) : false
  const ModeIcon = MODE_ICON[mode]
  const VolumeIcon = volume === 0 ? VolumeX : volume < 0.5 ? Volume1 : Volume2

  // ── 胶囊显隐 ──
  const keepCapsule = useCallback((ms: number = HIDE_DELAY) => {
    setCapsuleHidden(false)
    window.clearTimeout(hideTimer.current)
    hideTimer.current = window.setTimeout(() => {
      // 悬停胶囊本身、或设置面板开着时，不隐藏
      if (!capsuleHover.current && !settingsOpenRef.current) setCapsuleHidden(true)
    }, ms)
  }, [])

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (e.clientY > window.innerHeight - HOT_ZONE) keepCapsule()
    }
    window.addEventListener('mousemove', onMove)
    // 首次进入给 5 秒，让用户先看到控制条在哪。
    // 这里只挂 timer、不调 setState —— 初始就是可见的，effect 里同步 setState 会触发级联渲染。
    window.clearTimeout(hideTimer.current)
    hideTimer.current = window.setTimeout(() => {
      if (!capsuleHover.current && !settingsOpenRef.current) setCapsuleHidden(true)
    }, 5000)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.clearTimeout(hideTimer.current)
    }
  }, [keepCapsule])

  // ── 焦点与 Esc ──
  useEffect(() => {
    rootRef.current?.focus()
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      // Esc 分两级：先关设置面板，再退出视图
      if (settingsOpen) {
        setSettingsOpen(false)
        return
      }
      onExit()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [settingsOpen, onExit])

  const onTogglePlay = useCallback(() => {
    toggle()
    keepCapsule(KEY_KEEP)
  }, [toggle, keepCapsule])

  const placeholder = loading ? '正在取源…' : '暂无歌词'

  return (
    <div
      className="ps-root"
      ref={rootRef}
      tabIndex={-1}
      // 根容器聚焦时不显示焦点环：它是整块画布，画个框很突兀
      style={{ outline: 'none' }}
    >
      <ParticleStage
        className="ps-stage"
        cover={currentSong?.cover}
        params={params}
        grid={grid}
        lyricRef={lyricsRef}
      />

      {/* 顶部：返回 + 歌名 + 画质/设置 */}
      <div className="ps-top">
        <button type="button" className="ps-back" title="返回（Esc）" onClick={onExit}>
          <ChevronLeft size={18} strokeWidth={2} />
        </button>
        <div className="ps-spacer" />
        {loading && <span className="ps-chip">取源中…</span>}
        <button
          type="button"
          className={`ps-chip${settingsOpen ? ' on' : ''}`}
          title="设置"
          aria-expanded={settingsOpen}
          onClick={() => {
            const next = !settingsOpen
            setSettingsOpen(next)
            // 打开设置时把淡出计时器往后推；计时器到期时 settingsOpenRef 已经是 true，
            // 不会再隐藏（ref 在渲染后的 effect 里同步，早于 2.5s 的 timer）
            if (next) keepCapsule()
          }}
        >
          <Settings2 size={13} strokeWidth={2} />
          设置
        </button>
      </div>

      {(error || notice) && (
        <div className={`ps-notice${error ? ' error' : ''}`} role="status" aria-live="polite">
          {error || notice}
        </div>
      )}

      {settingsOpen && <ParticleSettings prefs={prefs} onChange={update} />}

      {/* 歌词：借点云姿态（ParticleStage 每帧写 --ps-yaw/--ps-pitch） */}
      {prefs.showLyrics && (
        <ParticleLyrics
          ref={lyricsRef}
          lines={lyrics}
          position={position}
          offset={lyricOffset}
          onSeek={seek}
          placeholder={placeholder}
        />
      )}

      {/* 悬浮胶囊控制条：中区三键连续（与参考图一致），右区一排工具图标 */}
      <div
        className={`ps-capsule${capsuleHidden ? ' is-hidden' : ''}`}
        onMouseEnter={() => {
          capsuleHover.current = true
          window.clearTimeout(hideTimer.current)
          setCapsuleHidden(false)
        }}
        onMouseLeave={() => {
          capsuleHover.current = false
          keepCapsule()
        }}
      >
        {/* 进度条贴胶囊顶弧：复用 Scrubber 拿到拖拽/键盘/无障碍，只把高度压成 3px */}
        <div className="ps-progress">
          <Scrubber
            value={progress}
            label="播放进度"
            valueText={`${formatTime(position)} / ${formatTime(total)}`}
            // 时长未知时按比例算会恒等于 seek(0)，此时降级为纯展示
            disabled={!currentSong || loading || !!error || total <= 0}
            onChange={total > 0 ? (v) => seek(v * total) : undefined}
          />
        </div>

        {/* 左区留空：grid 的 1fr auto 1fr 靠它把中区顶到绝对居中 */}
        <div className="ps-side" />

        <div className="ps-center">
          <button
            type="button"
            className="icon-btn"
            title="上一曲"
            aria-label="上一曲"
            onClick={() => {
              prev()
              keepCapsule(KEY_KEEP)
            }}
          >
            <SkipBack size={18} strokeWidth={2} fill="currentColor" />
          </button>
          <button
            type="button"
            className="play-btn"
            title={playing ? '暂停' : '播放'}
            aria-label={playing ? '暂停' : '播放'}
            disabled={!currentSong}
            onClick={onTogglePlay}
          >
            {playing ? (
              <Pause size={20} strokeWidth={2} fill="currentColor" />
            ) : (
              <Play size={20} strokeWidth={2} fill="currentColor" />
            )}
          </button>
          <button
            type="button"
            className="icon-btn"
            title="下一曲"
            aria-label="下一曲"
            onClick={() => {
              next()
              keepCapsule(KEY_KEEP)
            }}
          >
            <SkipForward size={18} strokeWidth={2} fill="currentColor" />
          </button>
        </div>

        <div className="ps-side end">
          <button
            type="button"
            className={`icon-btn ghost${liked ? ' on' : ''}`}
            title={liked ? '取消收藏' : '收藏'}
            aria-label={liked ? '取消收藏' : '收藏'}
            aria-pressed={liked}
            disabled={!currentSong}
            onClick={() => currentSong && toggleFavorite(currentSong)}
          >
            <Heart size={16} strokeWidth={2} fill={liked ? 'currentColor' : 'none'} />
          </button>
          <button
            type="button"
            className="icon-btn ghost"
            title={MODE_TEXT[mode]}
            aria-label={MODE_TEXT[mode]}
            onClick={() => {
              cycleMode()
              keepCapsule(KEY_KEEP)
            }}
          >
            <ModeIcon size={16} strokeWidth={2} />
          </button>
          {/* 音量：平时只有图标，悬停/聚焦时向上弹出竖向滑杆（复用 .vol-pop 的定位与过渡） */}
          <div className="ps-volume">
            <div className="vol-pop">
              <Scrubber
                variant="vol"
                vertical
                value={volume}
                label="音量"
                valueText={`${Math.round(volume * 100)}%`}
                onChange={setVolume}
              />
            </div>
            <button
              type="button"
              className="icon-btn ghost"
              title={volume === 0 ? '取消静音' : '静音'}
              aria-label={volume === 0 ? '取消静音' : '静音'}
              onClick={() => setVolume(volume === 0 ? 0.8 : 0)}
            >
              <VolumeIcon size={16} strokeWidth={2} />
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
