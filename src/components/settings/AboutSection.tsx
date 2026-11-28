import { useState } from 'react'
import { Info, RotateCcw } from 'lucide-react'
import { version as APP_VERSION } from '../../../package.json'
import { useConfirm } from '../../hooks/useConfirm'
import { SettingsCard } from './controls'

interface Props {
  /** 恢复所有偏好（外观/歌词/音效/音质），不碰账号、历史、收藏与歌单 */
  onResetAll: () => void
}

/** 关于：版本信息 + 恢复所有设置。 */
export default function AboutSection({ onResetAll }: Props) {
  const { confirm, dialog } = useConfirm()
  const [notice, setNotice] = useState('')

  const resetAll = async () => {
    const sure = await confirm({
      title: '恢复所有设置？',
      lines: [
        '会重置外观、桌面歌词样式、音效与音质档位。',
        '不会删除听歌历史、收藏、歌单、账号登录状态或云端数据。',
      ],
      confirmText: '恢复默认',
      danger: true,
    })
    if (!sure) return
    onResetAll()
    setNotice('已恢复默认设置')
  }

  return (
    <>
      <SettingsCard
        title="关于 GUAQ"
        desc="液态玻璃风格桌面音乐播放器"
        icon={<Info size={15} strokeWidth={2} />}
      >
        <div className="about-row">
          <span className="about-name">GUAQ</span>
          <span className="about-version">v{APP_VERSION}</span>
        </div>
        <p className="settings-note">
          音乐数据来自网易云、腾讯与酷狗，播放前会在本机做完整性体检。设置与偏好随账号备份到云端。
        </p>
      </SettingsCard>

      <SettingsCard
        title="恢复默认"
        desc="只重置偏好，不动你的听歌资产"
        icon={<RotateCcw size={15} strokeWidth={2} />}
      >
        <div className="about-reset-row">
          <p className="settings-note">
            重置外观、桌面歌词样式、音效与音质。听歌历史、收藏、歌单与账号状态都会保留。
          </p>
          <button type="button" className="account-btn danger" onClick={() => void resetAll()}>
            恢复所有设置
          </button>
        </div>
        {notice && (
          <p className="account-notice" role="status">
            {notice}
          </p>
        )}
      </SettingsCard>

      {dialog}
    </>
  )
}
