import { useEffect, useMemo, useRef } from 'react'
import {
  Heart,
  ListOrdered,
  Pause,
  Play,
  Repeat,
  Shuffle,
  SkipBack,
  SkipForward,
  Volume1,
  Volume2,
  VolumeX,
} from 'lucide-react'
import { formatTime, usePlayer } from '../hooks/usePlayer'
import type { PlayMode } from '../hooks/usePlayer'
import { coverUrl } from '../lib/mediaUrl'
import Scrubber from './Scrubber'
import Spectrum from './Spectrum'

/** 歌词当前行：取最后一条 time <= position 的行 */
function activeLyricIndex(times: number[], t: number): number {
  let idx = -1
  for (let i = 0; i < times.length; i++) {
    if (times[i] <= t) idx = i
    else break
  }
  return idx
}

const MODE_ICON: Record<PlayMode, typeof ListOrdered> = {
  order: ListOrdered,
  shuffle: Shuffle,
  loop: Repeat,
}

const MODE_TEXT: Record<PlayMode, string> = {
  order: '顺序播放',
  shuffle: '随机播放',
  loop: '单曲循环',
}

/** 播放页：唱片 + 元信息 + 频谱 + 歌词 + 控制台，全部接usePlayer 真实状态 */
export default function NowPlaying() {
  const {
    currentSong,
    playing,
    loadingUrlId,
    currentTime,
    duration,
    volume,
    lyrics,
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

  const lyricBox = useRef<HTMLDivElement>(null)
  const times = useMemo(() => lyrics.map((l) => l.time), [lyrics])
  const active = useMemo(() => activeLyricIndex(times, currentTime), [times, currentTime])

  // 歌词上下留白：给 .lyric-lines 加半容器高的 padding，让开头/结尾的行也能滚到中线
  // （否则首行需要的滚动位置为负，被 clamp 到 0 后高亮行贴顶）
  useEffect(() => {
    const box = lyricBox.current
    const lines = box?.firstElementChild as HTMLElement | null
    if (!box || !lines) return
    const applyPad = () => {
      const h = Math.max(0, Math.round(box.clientHeight / 2))
      lines.style.paddingTop = `${h}px`
      lines.style.paddingBottom = `${h}px`
    }
    applyPad()
    window.addEventListener('resize', applyPad)
    return () => window.removeEventListener('resize', applyPad)
  }, [lyrics])

  // 歌词滚动：把当前行平滑滚到容器中线（active 行位于第一层子元素 .lyric-lines 内）；
  // smooth 让换行时滚动过渡丝滑，而不是每句瞬移
  useEffect(() => {
    const box = lyricBox.current
    if (!box || active < 0) return
    const lines = box.firstElementChild
    const line = lines?.children[active] as HTMLElement | undefined
    if (!line) return
    box.scrollTo({
      top: Math.max(0, line.offsetTop - box.clientHeight / 2 + line.clientHeight / 2),
      behavior: 'smooth',
    })
  }, [active])

  // 引擎尚未拿到时长时，用歌曲声明时长兜底，避免进度条长期空着
  const total = duration || currentSong?.duration || 0
  const progress = total > 0 ? Math.min(1, currentTime / total) : 0
  const loading = loadingUrlId !== null
  const ModeIcon = MODE_ICON[mode]
  const VolumeIcon = volume === 0 ? VolumeX : volume < 0.5 ? Volume1 : Volume2
  const liked = currentSong ? favorites.some((f) => f.id === currentSong.id) : false

  return (
    <section className="np">
      <div className="np-stage">
        <div className="np-disc-wrap">
          <div className="np-disc-halo" aria-hidden="true" />
          <div className={`vinyl vinyl-spin${playing ? '' : ' paused'}`}>
            {currentSong?.cover ? (
              <img className="vinyl-sleeve" src={coverUrl(currentSong.cover)} alt="" />
            ) : (
              <div className="vinyl-sleeve-empty" aria-hidden="true" />
            )}
            <div className="tonearm rest" aria-hidden="true" />
          </div>
          <div className="np-meta">
            <h1 className="np-title truncate">{currentSong?.name ?? '未在播放'}</h1>
            <p className="np-artist truncate">{currentSong?.artists ?? '从搜索页添加歌曲'}</p>
            <p className="np-album truncate">{currentSong ? `GUAQ 原声 · ${MODE_TEXT[mode]}` : '—'}</p>
            <div className="np-tags">
              <span className="chip">GUAQ 原声</span>
              <span className="chip on">{MODE_TEXT[mode]}</span>
              {loading && <span className="chip">取源中…</span>}
            </div>
          </div>
        </div>

        <div className="np-spectrum glass-soft" aria-hidden="true">
          <Spectrum />
        </div>
      </div>

      <div className="np-panel">
        <div className="np-lyrics">
          {lyrics.length > 0 ? (
            <div className="lyric-scroll" ref={lyricBox}>
              <div className="lyric-lines">
                {lyrics.map((l, i) => (
                  <div
                    key={`${l.time}-${i}`}
                    className={`lyric-line${i === active ? ' on' : ''}${i < active ? ' past' : ''}`}
                  >
                    <span className="txt">{l.text}</span>
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <div className="lyric-scroll">
              <div className="lyric-lines">
                <div className="lyric-line past">
                  <span className="txt">{loading ? '正在取源…' : '暂无歌词'}</span>
                </div>
              </div>
            </div>
          )}
        </div>

        <div className="np-controls glass">
          {error && <p className="np-error">{error}</p>}

          <div className="np-progress">
            <span className="np-time">{formatTime(currentTime)}</span>
            <Scrubber value={progress} label="播放进度" onChange={(v) => seek(v * total)} />
            <span className="np-time dim">{formatTime(total)}</span>
          </div>

          {/* 控制条单行三区：左收藏 / 中三键绝对居中(1fr auto 1fr) / 右模式+音量 */}
          <div className="np-buttons">
            <div className="np-side">
              <button
                type="button"
                className={`icon-btn ghost${liked ? ' on' : ''}`}
                title={liked ? '取消收藏' : '收藏'}
                aria-label={liked ? '取消收藏' : '收藏'}
                aria-pressed={liked}
                disabled={!currentSong}
                onClick={() => currentSong && toggleFavorite(currentSong.id, currentSong)}
              >
                <Heart size={17} strokeWidth={2} fill={liked ? 'currentColor' : 'none'} />
              </button>
            </div>

            <div className="np-transport">
              <button type="button" className="icon-btn" title="上一曲" aria-label="上一曲" onClick={() => prev()}>
                <SkipBack size={22} strokeWidth={2} fill="currentColor" />
              </button>
              <button
                type="button"
                className="play-btn np-play"
                title={playing ? '暂停' : '播放'}
                aria-label={playing ? '暂停' : '播放'}
                onClick={() => toggle()}
                disabled={!currentSong}
              >
                {playing ? (
                  <Pause size={24} strokeWidth={2} fill="currentColor" />
                ) : (
                  <Play size={24} strokeWidth={2} fill="currentColor" />
                )}
              </button>
              <button type="button" className="icon-btn" title="下一曲" aria-label="下一曲" onClick={() => next()}>
                <SkipForward size={22} strokeWidth={2} fill="currentColor" />
              </button>
            </div>

            <div className="np-side end">
              <button
                type="button"
                className="icon-btn"
                title={MODE_TEXT[mode]}
                aria-label={MODE_TEXT[mode]}
                onClick={() => cycleMode()}
              >
                <ModeIcon size={18} strokeWidth={2} />
              </button>
              <div className="np-volume">
                <div className="vol-pop">
                  <Scrubber variant="vol" vertical value={volume} label="音量" onChange={setVolume} />
                </div>
                <button
                  type="button"
                  className="icon-btn"
                  title={volume === 0 ? '取消静音' : '静音'}
                  aria-label={volume === 0 ? '取消静音' : '静音'}
                  onClick={() => setVolume(volume === 0 ? 0.8 : 0)}
                >
                  <VolumeIcon size={18} strokeWidth={2} />
                </button>
              </div>
            </div>
          </div>

          <p className="np-hint">
            {loading ? '正在落地音频…' : playing ? '空格播放/暂停 · ←→ 快进退 · N/P 切歌' : 'GUAQ'}
          </p>
        </div>
      </div>
    </section>
  )
}