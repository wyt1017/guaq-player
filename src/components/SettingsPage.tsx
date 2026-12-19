import { useEffect, useRef } from 'react'
import { ArrowLeft, Cloud, Keyboard, Palette, Play, SlidersHorizontal } from 'lucide-react'
import type { useAccount } from '../hooks/useAccount'
import type { useCloudSync } from '../hooks/useCloudSync'
import { resetLyricPrefs } from '../hooks/useLyricPrefs'
import { resetFxSettings } from '../hooks/useFxSettings'
import { setAudioQuality } from '../hooks/useAudioQuality'
import { useScrollMask } from '../hooks/useScrollMask'
import AccountPanel from './AccountPanel'
import AppearanceSection from './settings/AppearanceSection'
import AudioSection from './settings/AudioSection'
import DesktopLyricSection from './settings/DesktopLyricSection'
import PlaybackSection from './settings/PlaybackSection'
import ShortcutsSection from './settings/ShortcutsSection'
import AboutSection from './settings/AboutSection'
import type { AppearanceProps } from './settings/AppearanceControls'
import type { SettingsTab } from './settings/types'
import PageHeader from './ui/PageHeader'
import IconButton from './ui/IconButton'

interface Props extends AppearanceProps {
  tab: SettingsTab
  onTab: (tab: SettingsTab) => void
  /** 返回打开设置前的页面 */
  onBack: () => void
  account: ReturnType<typeof useAccount>
  sync: ReturnType<typeof useCloudSync>
  favorites: unknown[]
  playlists: unknown[]
  onOpenAccount?: () => void
}

const TABS: { key: SettingsTab; label: string; Icon: typeof Play }[] = [
  { key: 'playback', label: '播放', Icon: Play },
  { key: 'appearance', label: '外观', Icon: Palette },
  { key: 'audio', label: '音频', Icon: SlidersHorizontal },
  { key: 'shortcuts', label: '快捷键', Icon: Keyboard },
  { key: 'account', label: '账号与数据', Icon: Cloud },
]

/**
 * 设置页：左侧分类导航（播放 / 外观 / 音频 / 快捷键 / 账号与数据）+ 右侧内容面板。
 *
 * 复刻现有全部设置项与控件，不丢功能：
 *  - 播放：在线播放音质 / 睡眠定时 / 歌曲间淡入淡出 / 任务栏快捷播控 + 桌面歌词样式与校准；
 *  - 外观：歌词主题 / 背景模式 / 自定义图库 / 背景玻璃；
 *  - 音频：EQ / 低音 / 混响 / 空间音频与恢复默认；
 *  - 快捷键：键位表全部由 src/lib/shortcuts.ts 真源生成；
 *  - 账号与数据：账号面板（登录/同步/备份/退出）+ 关于与恢复所有设置。
 *
 * 右侧内容容器自身滚动（带底部渐隐遮罩），页面本身不产生整页滚动。
 */
export default function SettingsPage({
  tab,
  onTab,
  onBack,
  account,
  sync,
  favorites,
  playlists,
  onOpenAccount,
  ...appearance
}: Props) {
  const scrollRef = useRef<HTMLDivElement>(null)

  // 切分类时回到顶部：从很长的「快捷键」切到「外观」不该停在中段
  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 })
  }, [tab])

  const { isScroll } = useScrollMask<HTMLDivElement>(`${tab}`, scrollRef)

  const resetAppearance = () => {
    appearance.onLyricTheme('glass')
    appearance.onBgMode('blob')
    appearance.onCustomBg('')
    appearance.onBgGlass(1)
  }

  const resetAll = () => {
    resetAppearance()
    resetLyricPrefs()
    resetFxSettings()
    setAudioQuality('high')
  }

  const section = (() => {
    switch (tab) {
      case 'playback':
        return (
          <>
            <PlaybackSection />
            <div className="settings-subhead">桌面歌词</div>
            <DesktopLyricSection />
          </>
        )
      case 'appearance':
        return <AppearanceSection {...appearance} onReset={resetAppearance} />
      case 'audio':
        return <AudioSection />
      case 'shortcuts':
        return <ShortcutsSection />
      case 'account':
        return (
          <>
            <AccountPanel
              account={account}
              sync={sync}
              favorites={favorites}
              playlists={playlists}
              onOpenAccount={onOpenAccount}
            />
            <div className="settings-subhead">关于与重置</div>
            <AboutSection onResetAll={resetAll} />
          </>
        )
    }
  })()

  return (
    <section className="view-page settings-view" data-settings-tab={tab} aria-label="设置">
      <PageHeader
        className="settings-page-head"
        eyebrow="SETTINGS"
        back={
          <IconButton label="返回" title="返回上一页" className="page-back" onClick={onBack}>
            <ArrowLeft size={17} strokeWidth={2} />
          </IconButton>
        }
        title="设置"
        subtitle="播放、外观、音频与账号数据"
      />

      <div className="settings-layout">
        <nav className="settings-cat" aria-label="设置分类">
          {TABS.map(({ key, label, Icon }) => (
            <button
              key={key}
              type="button"
              className={tab === key ? 'on' : undefined}
              aria-current={tab === key ? 'page' : undefined}
              onClick={() => onTab(key)}
            >
              <Icon size={16} strokeWidth={2} />
              <span>{label}</span>
            </button>
          ))}
        </nav>

        <div
          className={`settings-pane${isScroll ? ' is-scroll' : ''}`}
          ref={scrollRef}
          aria-label="设置内容"
        >
          <div className="settings-content">{section}</div>
        </div>
      </div>
    </section>
  )
}
