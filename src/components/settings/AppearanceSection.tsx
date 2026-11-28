import { Palette, RotateCcw } from 'lucide-react'
import AppearanceControls, { type AppearanceProps } from './AppearanceControls'
import { SettingsCard } from './controls'

interface Props extends AppearanceProps {
  /** 恢复默认外观（歌词主题/背景模式/自定义素材/玻璃程度） */
  onReset: () => void
}

/**
 * 外观：主窗口歌词主题 + 背景模式 + 自定义素材。
 *
 * 与播放页 AppearanceMenu 共用 AppearanceControls；这里只提供页面级外壳与重置。
 * 注意与「桌面歌词」分类区分：这里只影响主窗口，不影响独立歌词浮窗。
 */
export default function AppearanceSection({ onReset, ...appearance }: Props) {
  return (
    <SettingsCard
      title="主窗口外观"
      desc="歌词主题与背景只作用于主界面；桌面歌词浮窗的样式在「桌面歌词」分类里"
      icon={<Palette size={15} strokeWidth={2} />}
      foot={
        <button type="button" className="seg settings-reset" onClick={onReset}>
          <RotateCcw size={13} strokeWidth={2} />
          恢复默认外观
        </button>
      }
    >
      <AppearanceControls {...appearance} />
    </SettingsCard>
  )
}
