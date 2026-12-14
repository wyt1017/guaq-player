import { useMemo } from 'react'
import {
  Heart,
  ListOrdered,
  Pause,
  Play,
  Repeat,
  Repeat1,
  Shuffle,
  SkipBack,
  SkipForward,
  Sparkles,
  Volume1,
  Volume2,
  VolumeX,
} from 'lucide-react'
import { formatTime, keyOf, usePlayer, usePosition } from '../hooks/usePlayer'
import type { PlayMode } from '../hooks/usePlayer'
import { coverUrl } from '../lib/mediaUrl'
import { PLAY_MODE_LABEL } from '../lib/playMode'
import { useLyricPrefs, useLyricOffset } from '../hooks/useLyricPrefs'
import { useLyricScroll } from '../hooks/useLyricScroll'
import { activeLyricIndex } from '../lib/lyrics'
import LyricLines from './LyricLines'
import LyricPrefsMenu from './LyricPrefsMenu'
import AppearanceMenu from './AppearanceMenu'
import FxMenu from './FxMenu'
import type { BgMode, LyricTheme } from '../hooks/useAppearance'
import Scrubber from './Scrubber'
import Spectrum from './Spectrum'

const MODE_ICON: Record<PlayMode, typeof ListOrdered> = {
  order: ListOrdered,
  repeat: Repeat,
  shuffle: Shuffle,
  loop: Repeat1,
}

// 文案来自唯一真源：顺序播放与列表循环是两档，不能靠各组件各写一份
const MODE_TEXT = PLAY_MODE_LABEL

interface Props {
  /** 歌词主题（glass/focus/flow）——由 App 持有，CSS 按 data 属性消费 */
  lyricTheme: LyricTheme
  /** 当前背景模式，仅用于设置面板回显 */
  bgMode: BgMode
  /** custom 模式的背景图文件名（设置面板回显/操作用） */
  customBg: string
  /** 玻璃透明度乘数（0.2~2） */
  bgGlass: number
  onLyricTheme: (v: LyricTheme) => void
  onBgMode: (v: BgMode) => void
  /** 设置/清空自定义背景图文件名 */
  onCustomBg: (file: string) => void
  /** 调玻璃透明度 */
  onBgGlass: (v: number) => void
  /** 进入粒子空间（沉浸式点云视图） */
  onOpenParticle: () => void
  /** 空态「去搜索页找歌」：此前那句「从搜索页添加歌曲」是死文案，用户得自己找 tab */
  onOpenSearch: () => void
}

/** 播放页：唱片 + 元信息 + 频谱 + 歌词 + 控制台，全部接usePlayer 真实状态 */
export default function NowPlaying({
  lyricTheme,
  bgMode,
  customBg,
  bgGlass,
  onLyricTheme,
  onBgMode,
  onCustomBg,
  onBgGlass,
  onOpenParticle,
  onOpenSearch,
}: Props) {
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
    favorites,
    toggle,
    next,
    prev,
    seek,
    setVolume,
    cycleMode,
    toggleFavorite,
  } = usePlayer()
  // 播放进度走独立高频通道：本组件 250ms 刷新一次是必要的（进度条/歌词高亮），
  // 但不再拖上全量快照的其余 8 个消费组件
  const position = usePosition()

  // ── 桌面歌词样式偏好（右键开关弹出设置）；状态与持久化见 useLyricPrefs ──
  const { lyricPrefs, applyLyricPrefs } = useLyricPrefs()

  const times = useMemo(() => lyrics.map((l) => l.time), [lyrics])
  // 手动校准偏移：把播放进度平移后再比对此刻该高亮哪一句。
  // 嵌入 LRC 的 [offset] 已在解析时并入每行 time；此处仅覆盖「仍差一点」的情况。
  // 按歌曲取偏移：全局单值会让「校准一首带偏全部」，本曲没校准过才回退全局值。
  const lyricOffset = useLyricOffset(currentSong ? keyOf(currentSong) : '')
  const adjusted = position + lyricOffset
  const active = useMemo(() => activeLyricIndex(times, adjusted), [times, adjusted])
  // 歌词滚动（上下留白 + 滚到中线）见 useLyricScroll
  const lyricBox = useLyricScroll(lyrics, active)

  // 引擎尚未拿到时长时，用歌曲声明时长兜底，避免进度条长期空着
  const total = duration || currentSong?.duration || 0
  const progress = total > 0 ? Math.min(1, position / total) : 0
  const loading = loadingUrlId !== null
  // 进度条禁用条件：无当前曲、取源中、或确有错误时禁用；仅「时长未知」不禁用。
  // 时长未知只说明按比例 seek 算不出目标位置，但进度条本身仍可用（见 onChange 分支），
  // 原先按 total<=0 禁用会让「上游没给 duration」的曲目进度条彻底不可拖。
  const scrubDisabled = !currentSong || loading || !!error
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
            {currentSong ? (
              <p className="np-artist truncate">{currentSong.artists}</p>
            ) : (
              <>
                <p className="np-artist">还没有在播放的歌曲</p>
                {/* 空态给可点的下一步：原文案「从搜索页添加歌曲」不可点，
                    新用户得自己去标题栏一排图标里找（体验审查遗留项）。 */}
                <button type="button" className="np-empty-act" onClick={onOpenSearch}>
                  去搜索页找歌
                </button>
              </>
            )}
            <p className="np-album truncate">
              {currentSong ? `GUAQ 原声 · ${MODE_TEXT[mode]}` : '—'}
            </p>
            <div className="np-tags">
              <span className="chip">GUAQ 原声</span>
              <span className="chip on">{MODE_TEXT[mode]}</span>
              {loading && <span className="chip">正在准备…</span>}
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
              <LyricLines lines={lyrics} active={active} showTrans={lyricPrefs.showTrans} />
            </div>
          ) : (
            <div className="lyric-scroll">
              <div className="lyric-lines">
                <div className="lyric-line past">
                  <span className="txt">
                    {loading
                      ? '正在准备音源…'
                      : currentSong
                        ? '这首歌暂时没有歌词'
                        : '选一首歌开始播放'}
                  </span>
                </div>
              </div>
            </div>
          )}
        </div>

        <div className="np-controls glass">
          {error && <p className="np-error">{error}</p>}
          {/* 自动跳歌提示：与 error 分开，不会随下一次成功播放立刻消失，
              aria-live=polite 让屏幕阅读器也能读到「已跳过」 */}
          {notice && (
            <p className="np-notice" role="status" aria-live="polite">
              {notice}
            </p>
          )}

          <div className="np-progress">
            <span className="np-time">{formatTime(position)}</span>
            <Scrubber
              value={progress}
              label="播放进度"
              // 屏幕阅读器读「1:23 / 3:45」而非裸数字 37
              valueText={`${formatTime(position)} / ${formatTime(total)}`}
              // 时长已知时按比例换算成秒；未知（total=0）时进度条本身无法表达「拖到哪」，
              // 直接按比例算会恒等于 seek(0)，故此时不给 onChange（降级为纯展示），
              // 而不是让用户拖了却毫无反馈。
              disabled={scrubDisabled}
              onChange={total > 0 ? (v) => seek(v * total) : undefined}
            />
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
                <LyricPrefsMenu prefs={lyricPrefs} onApply={applyLyricPrefs} />
              )}
              {/* 外观设置：歌词主题 + 背景模式（全平台可用，不依赖桌面桥） */}
              <AppearanceMenu
                lyricTheme={lyricTheme}
                bgMode={bgMode}
                customBg={customBg}
                bgGlass={bgGlass}
                onLyricTheme={onLyricTheme}
                onBgMode={onBgMode}
                onCustomBg={onCustomBg}
                onBgGlass={onBgGlass}
              />
              {/* 粒子空间：从标签行移到这里，与控制条其它圆形按钮同一组。
                  放在组尾而非最前——它切换的是整页形态，不是当前曲目的操作，
                  混进「收藏」旁边容易被误当成点赞一类的快捷动作。 */}
              <button
                type="button"
                className="icon-btn ghost"
                title="粒子空间（P）"
                aria-label="粒子空间"
                onClick={onOpenParticle}
              >
                <Sparkles size={17} strokeWidth={2} />
              </button>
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
              {/* 声音设置（音质档位 + EQ/重低音/混响/空间音频）：
                  从左侧组移到「播放顺序」旁——音质是播放输出属性，与循环模式同侧；
                  左侧组保留「针对这首歌」的操作（收藏 / 外观 / 粒子空间）。
                  音频图未接入时按钮仍可点开，面板里会说明原因。 */}
              <FxMenu />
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
                    valueText={`${Math.round(volume * 100)}%`}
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
            {loading
              ? '正在落地音频…'
              : playing
                ? 'Ctrl+Alt+P 播放/暂停 · Ctrl+Shift+←→ 快进退 · 设置里查看全部快捷键'
                : 'GUAQ'}
          </p>
        </div>
      </div>
    </section>
  )
}
