import { useMemo } from 'react'
import { Sparkles } from 'lucide-react'
import { formatTime, SOURCE_LABEL, usePlayer, usePosition } from '../hooks/usePlayer'
import type { Song } from '../hooks/usePlayer'
import { PLAY_MODE_LABEL } from '../lib/playMode'
import { useLyricPrefs } from '../hooks/useLyricPrefs'
import { useLyricScroll } from '../hooks/useLyricScroll'
import { activeLyricIndex } from '../lib/lyrics'
import { AUDIO_QUALITY_META, useAudioQuality } from '../hooks/useAudioQuality'
import LyricLines from './LyricLines'
import AppearanceMenu from './AppearanceMenu'
import FxMenu from './FxMenu'
import type { BgMode, LyricTheme } from '../hooks/useAppearance'
import Spectrum from './Spectrum'
import CoverThumb from './CoverThumb'
import PageHeader from './ui/PageHeader'
import Button from './ui/Button'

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
  /** 空态「去搜索页找歌」 */
  onOpenSearch: () => void
}

/**
 * 正在播放（Hero）：左侧封面 + 右侧露出的黑胶 + 元信息/频谱，右侧紧凑歌词面板。
 *
 * 黑胶必须两层：外层 `.vinyl-slot` 只负责定位（top 50% + translateY(-50%) 垂直居中），
 * 内层 `.vinyl-disc` 只做 `transform: rotate(...)` 匀速自转，圆心恒为自身中心。
 * 绝不能在旋转元素上同时写 translate/left 定位 —— 那会让旋转轴偏离圆心导致偏心抖动。
 *
 * 整套播控已统一收到底部常驻播放条，本页不再重复控制台；页头右侧保留
 * 外观、音效、粒子空间入口。桌面歌词开关放在底部播放条，样式设置在设置页。
 */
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
  const { currentSong, playing, loadingUrlId, duration, mode, toggle, lyrics } = usePlayer()
  const position = usePosition()
  const { quality } = useAudioQuality()
  const { lyricPrefs } = useLyricPrefs()

  const times = useMemo(() => lyrics.map((l) => l.time), [lyrics])
  const active = useMemo(() => activeLyricIndex(times, position), [times, position])
  const lyricBox = useLyricScroll(lyrics, active)

  const total = duration || currentSong?.duration || 0
  const loading = loadingUrlId !== null
  const qualityLabel = AUDIO_QUALITY_META.find((q) => q.id === quality)?.label ?? '高品质'
  const album = currentSong ? (currentSong as Song & { album?: string }).album : undefined
  const metaLine = currentSong
    ? [
        album,
        SOURCE_LABEL[currentSong.source ?? 'netease'],
        formatTime(total || currentSong.duration),
      ]
        .filter(Boolean)
        .join(' · ')
    : ''

  return (
    <section className="view-page now-view" aria-label="正在播放">
      <PageHeader
        eyebrow="NOW PLAYING"
        title="正在播放"
        subtitle="沉浸在你的音乐里，让光影跟着旋律走"
        actions={
          <>
            <AppearanceMenu
              variant="button"
              lyricTheme={lyricTheme}
              bgMode={bgMode}
              customBg={customBg}
              bgGlass={bgGlass}
              onLyricTheme={onLyricTheme}
              onBgMode={onBgMode}
              onCustomBg={onCustomBg}
              onBgGlass={onBgGlass}
            />
            <FxMenu variant="button" />
            <Button
              size="sm"
              variant="secondary"
              icon={<Sparkles size={15} strokeWidth={2} />}
              onClick={onOpenParticle}
            >
              粒子空间
            </Button>
          </>
        }
      />

      <div className="np-hero">
        <div className="np-hero-art">
          <div className="art-stage">
            <div className="art-halo" aria-hidden="true" />
            {/* 外层只定位（水平右移、垂直居中），内层只绕自身圆心匀速旋转 */}
            <div className="vinyl-slot" aria-hidden="true">
              <div className={`vinyl-disc${playing ? '' : ' paused'}`}>
                <span className="vinyl-label" />
                <span className="vinyl-hole" />
              </div>
            </div>
            <button
              type="button"
              className="hero-sleeve"
              title={currentSong ? (playing ? '点击暂停' : '点击播放') : '去搜索页找歌'}
              aria-label={currentSong ? (playing ? '暂停' : '播放') : '去搜索页找歌'}
              onClick={() => (currentSong ? toggle() : onOpenSearch())}
            >
              <CoverThumb
                cover={currentSong?.cover}
                name={currentSong?.name ?? 'GUAQ'}
                className="hero-cover"
              />
            </button>
          </div>

          <div className="hero-meta">
            <h2 className="hero-title" title={currentSong?.name}>
              {currentSong?.name ?? '未在播放'}
            </h2>
            {currentSong ? (
              <p className="hero-artist" title={currentSong.artists}>
                {currentSong.artists}
              </p>
            ) : (
              <p className="hero-artist">还没有在播放的歌曲</p>
            )}
            {currentSong ? (
              <p className="hero-album" title={metaLine}>
                {metaLine}
              </p>
            ) : (
              <Button size="sm" variant="secondary" onClick={onOpenSearch}>
                去搜索页找歌
              </Button>
            )}
            <div className="hero-tags">
              <span className="ui-pill">GUAQ 原声</span>
              <span className="ui-pill accent">{PLAY_MODE_LABEL[mode]}</span>
              <span className="ui-pill">{qualityLabel}</span>
              {loading && <span className="ui-pill">正在准备…</span>}
            </div>
          </div>

          <div className="hero-wave" aria-hidden="true">
            <Spectrum maxHeight={22} minHeight={4} className="hero-wave-bars" />
          </div>
        </div>

        {/* 歌词面板不挂玻璃类：无填充、无模糊、无描边，背景光影直接穿过；
            不显示「歌词」标题与空态提示，左上角也不放按钮（桌面歌词开关在底部播放条） */}
        <div className="hero-lyric" id="heroLyric">
          <div className="hero-lyric-box">
            {lyrics.length > 0 && (
              <div className="hero-lyric-scroll lyric-scroll" ref={lyricBox}>
                <LyricLines lines={lyrics} active={active} showTrans={lyricPrefs.showTrans} />
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  )
}
