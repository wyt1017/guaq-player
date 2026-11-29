import { useEffect, useRef } from 'react'
import {
  ArrowLeft,
  Captions,
  Cloud,
  Info,
  Keyboard,
  Music2,
  Palette,
  SlidersHorizontal,
} from 'lucide-react'
import type { useAccount } from '../hooks/useAccount'
import type { useCloudSync } from '../hooks/useCloudSync'
import { resetLyricPrefs } from '../hooks/useLyricPrefs'
import { resetFxSettings } from '../hooks/useFxSettings'
import { setAudioQuality } from '../hooks/useAudioQuality'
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

const TABS: { key: SettingsTab; label: string; Icon: typeof Music2 }[] = [
  { key: 'playback', label: '播放相关', Icon: Music2 },
  { key: 'audio', label: '声音效果', Icon: SlidersHorizontal },
  { key: 'appearance', label: '外观', Icon: Palette },
  { key: 'lyric', label: '桌面歌词', Icon: Captions },
  { key: 'shortcuts', label: '快捷键', Icon: Keyboard },
  { key: 'account', label: '账号与数据', Icon: Cloud },
  { key: 'about', label: '关于', Icon: Info },
]

/**
 * 设置页：左侧分类 + 右侧滚动内容。
 *
 * 所有控件都复用播放页浮层那一套（AppearanceControls / AudioFxControls /
 * LyricStyleControls），本页只负责页面级排版与「恢复默认」编排。
 * 账号面板由 App 传入同一份 useAccount / useCloudSync 实例，避免重复起同步定时器。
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
        return <PlaybackSection />
      case 'audio':
        return <AudioSection />
      case 'appearance':
        return <AppearanceSection {...appearance} onReset={resetAppearance} />
      case 'lyric':
        return <DesktopLyricSection />
      case 'shortcuts':
        return <ShortcutsSection />
      case 'account':
        return (
          <AccountPanel
            account={account}
            sync={sync}
            favorites={favorites}
            playlists={playlists}
            onOpenAccount={onOpenAccount}
          />
        )
      case 'about':
        return <AboutSection onResetAll={resetAll} />
    }
  })()

  return (
    <section className="page settings-page" data-settings-tab={tab}>
      <PageHeader
        className="settings-page-head"
        back={
          <IconButton label="返回" className="settings-back" onClick={onBack}>
            <ArrowLeft size={17} strokeWidth={2} />
          </IconButton>
        }
        title="设置"
        subtitle="播放、声音、外观与账号"
      />

      <div className="settings-body">
        <nav className="settings-nav" aria-label="设置分类">
          {TABS.map(({ key, label, Icon }) => (
            <button
              key={key}
              type="button"
              className={tab === key ? 'on' : undefined}
              aria-current={tab === key ? 'page' : undefined}
              onClick={() => onTab(key)}
            >
              <Icon size={15} strokeWidth={2} />
              <span>{label}</span>
            </button>
          ))}
        </nav>

        <div className="settings-scroll" ref={scrollRef}>
          <div className="settings-content">{section}</div>
        </div>
      </div>
    </section>
  )
}
