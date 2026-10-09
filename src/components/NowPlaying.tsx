import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import {
  Captions,
  Columns2,
  Heart,
  ListOrdered,
  Lock,
  Pause,
  Play,
  Repeat,
  Rows2,
  Shuffle,
  SkipBack,
  SkipForward,
  Type,
  Unlock,
  Volume1,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react'
import { formatTime, keyOf, usePlayer } from '../hooks/usePlayer'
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

  // ── 桌面歌词样式偏好（右键开关弹出设置） ─────────────────────────
  const lyricPrefsKey = 'guaq.lyricPrefs'
  const defaultLyricPrefs = (): GuaqLyricPrefs => ({
    mode: 'double',
    fontSize: 22,
    cur: '#ffffff',
    dim: '#aab2bd',
    locked: true,
  })
  const loadLyricPrefs = (): GuaqLyricPrefs => {
    try {
      const raw = localStorage.getItem(lyricPrefsKey)
      if (raw) return { ...defaultLyricPrefs(), ...JSON.parse(raw) }
    } catch {
      /* 解析失败用默认 */
    }
    return defaultLyricPrefs()
  }
  const [lyricPrefs, setLyricPrefs] = useState<GuaqLyricPrefs>(loadLyricPrefs)
  const [lyricMenuOpen, setLyricMenuOpen] = useState(false)

  // 首渲染时把当前（含本地持久化）偏好同步给主进程，保证首次/重启拖进浮窗
  useEffect(() => {
    window.guaq?.lyricSetPrefs(lyricPrefs)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const applyLyricPrefs = (patch: Partial<GuaqLyricPrefs>) => {
    setLyricPrefs((prev) => {
      const next = { ...prev, ...patch }
      window.guaq?.lyricSetPrefs(next)
      try {
        window.localStorage.setItem(lyricPrefsKey, JSON.stringify(next))
      } catch {
        /* 忽略写入失败 */
      }
      return next
    })
  }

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
  const liked = currentSong ? favorites.some((f) => keyOf(f) === keyOf(currentSong)) : false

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
            <p className="np-album truncate">
              {currentSong ? `GUAQ 原声 · ${MODE_TEXT[mode]}` : '—'}
            </p>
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
                onClick={() => currentSong && toggleFavorite(currentSong)}
              >
                <Heart size={17} strokeWidth={2} fill={liked ? 'currentColor' : 'none'} />
              </button>
              {typeof window !== 'undefined' && window.guaq?.isDesktop && (
                <div className="np-lyric-btn">
                  {lyricMenuOpen && (
                    <div
                      className="lyric-menu-backdrop"
                      aria-hidden="true"
                      onClick={() => setLyricMenuOpen(false)}
                    />
                  )}
                  <button
                    type="button"
                    className="icon-btn ghost"
                    title="桌面歌词 (L) · 右键设置"
                    aria-label="切换桌面歌词（右键可设置样式）"
                    onClick={() => window.guaq?.lyricToggle()}
                    onContextMenu={(e) => {
                      e.preventDefault()
                      setLyricMenuOpen((v) => !v)
                    }}
                    onKeyDown={(e) => {
                      // 键盘入口：菜单键 或 Shift+F10，等价于右键打开设置菜单
                      if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
                        e.preventDefault()
                        setLyricMenuOpen((v) => !v)
                      }
                    }}
                  >
                    <Captions size={17} strokeWidth={2} />
                  </button>

                  {lyricMenuOpen && (
                    <div className="lyric-menu glass-soft" onClick={(e) => e.stopPropagation()}>
                      <div className="lyric-menu-head">
                        <span>桌面歌词设置</span>
                        <button
                          type="button"
                          className="icon-btn ghost"
                          aria-label="关闭"
                          onClick={() => setLyricMenuOpen(false)}
                        >
                          <X size={14} />
                        </button>
                      </div>

                      {/* 锁定 / 移动：锁定=鼠标穿透不挡操作；解锁=可拖动移动 */}
                      <div className="lyric-field">
                        <label>
                          {lyricPrefs.locked ? <Lock size={13} /> : <Unlock size={13} />}
                          {lyricPrefs.locked ? '锁定位置' : '可拖动移动'}
                        </label>
                        <button
                          type="button"
                          className={`seg toggle${lyricPrefs.locked ? ' on' : ''}`}
                          onClick={() => applyLyricPrefs({ locked: !lyricPrefs.locked })}
                        >
                          {lyricPrefs.locked ? '已锁定' : '解锁拖动'}
                        </button>
                      </div>

                      {/* 单行 / 双行 */}
                      <div className="lyric-field">
                        <label>显示方式</label>
                        <div className="lyric-btnrow">
                          <button
                            type="button"
                            className={`seg${lyricPrefs.mode === 'single' ? ' on' : ''}`}
                            onClick={() => applyLyricPrefs({ mode: 'single' })}
                          >
                            <Rows2 size={13} />
                            单行
                          </button>
                          <button
                            type="button"
                            className={`seg${lyricPrefs.mode === 'double' ? ' on' : ''}`}
                            onClick={() => applyLyricPrefs({ mode: 'double' })}
                          >
                            <Columns2 size={13} />
                            双行
                          </button>
                        </div>
                      </div>

                      {/* 字号 */}
                      <div className="lyric-field">
                        <label>
                          <Type size={13} />
                          字号 {lyricPrefs.fontSize}px
                        </label>
                        <input
                          type="range"
                          min={14}
                          max={40}
                          step={1}
                          value={lyricPrefs.fontSize}
                          onChange={(e) => {
                            const v = Number(e.target.value)
                            applyLyricPrefs({ fontSize: v })
                          }}
                        />
                      </div>

                      {/* 颜色：改为带文字标签的色块，避免纯圆钮太小点不中/无法外显 */}
                      <div className="lyric-field">
                        <label>当前句颜色</label>
                        <div className="lyric-swatches">
                          {[
                            { c: '#ffffff', n: '白' },
                            { c: '#ff5a5a', n: '红' },
                            { c: '#ffb638', n: '橙' },
                            { c: '#ffe65a', n: '黄' },
                            { c: '#6bff5a', n: '绿' },
                            { c: '#5adcff', n: '青' },
                            { c: '#8ab4ff', n: '蓝' },
                            { c: '#ff8adc', n: '粉' },
                          ].map(({ c, n }) => (
                            <button
                              key={c}
                              type="button"
                              className={`lyric-swatch-pick${lyricPrefs.cur === c ? ' active' : ''}`}
                              style={{ '--sw': c } as CSSProperties}
                              onClick={() => applyLyricPrefs({ cur: c })}
                            >
                              <i className="sw-dot" style={{ background: c }} />
                              <span>{n}</span>
                            </button>
                          ))}
                          <label className="lyric-picker lyric-picker-custom" title="自定义颜色">
                            <input
                              type="color"
                              value={lyricPrefs.cur}
                              onChange={(e) => applyLyricPrefs({ cur: e.target.value })}
                            />
                            <i className="sw-dot" style={{ background: lyricPrefs.cur }} />
                            <span>自定义</span>
                          </label>
                        </div>
                      </div>
                      <div className="lyric-field">
                        <label>次要句颜色</label>
                        <div className="lyric-swatches">
                          {[
                            { c: '#aab2bd', n: '灰' },
                            { c: '#6b7280', n: '深灰' },
                            { c: '#ff8a8a', n: '红' },
                            { c: '#ffd48a', n: '杏' },
                            { c: '#b7e8a6', n: '绿' },
                            { c: '#a8d8ff', n: '蓝' },
                            { c: '#c7b8ff', n: '紫' },
                            { c: '#ffb8e2', n: '粉' },
                          ].map(({ c, n }) => (
                            <button
                              key={c}
                              type="button"
                              className={`lyric-swatch-pick dim${lyricPrefs.dim === c ? ' active' : ''}`}
                              style={{ '--sw': c } as CSSProperties}
                              onClick={() => applyLyricPrefs({ dim: c })}
                            >
                              <i className="sw-dot" style={{ background: c }} />
                              <span>{n}</span>
                            </button>
                          ))}
                          <label className="lyric-picker lyric-picker-custom" title="自定义颜色">
                            <input
                              type="color"
                              value={lyricPrefs.dim}
                              onChange={(e) => applyLyricPrefs({ dim: e.target.value })}
                            />
                            <i className="sw-dot" style={{ background: lyricPrefs.dim }} />
                            <span>自定义</span>
                          </label>
                        </div>
                      </div>

                      <p className="lyric-menu-tip">解锁后可拖动歌词浮窗到任意位置</p>
                    </div>
                  )}
                </div>
              )}
            </div>

            <div className="np-transport">
              <button
                type="button"
                className="icon-btn"
                title="上一曲"
                aria-label="上一曲"
                onClick={() => prev()}
              >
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
              <button
                type="button"
                className="icon-btn"
                title="下一曲"
                aria-label="下一曲"
                onClick={() => next()}
              >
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
                  <Scrubber
                    variant="vol"
                    vertical
                    value={volume}
                    label="音量"
                    onChange={setVolume}
                  />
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
