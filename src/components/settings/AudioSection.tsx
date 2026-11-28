import { RotateCcw, SlidersHorizontal } from 'lucide-react'
import { resetFxSettings } from '../../hooks/useFxSettings'
import AudioFxControls from './AudioFxControls'
import { SettingsCard } from './controls'

/** 声音效果：与播放页 FxMenu 共用 AudioFxControls，只多一个恢复默认入口。 */
export default function AudioSection() {
  return (
    <SettingsCard
      title="声音效果"
      desc="EQ、低音、混响与空间音频只影响本机播放；参数会随账号偏好备份"
      icon={<SlidersHorizontal size={15} strokeWidth={2} />}
      foot={
        <button type="button" className="seg settings-reset" onClick={resetFxSettings}>
          <RotateCcw size={13} strokeWidth={2} />
          恢复默认音效
        </button>
      }
    >
      <AudioFxControls />
    </SettingsCard>
  )
}
