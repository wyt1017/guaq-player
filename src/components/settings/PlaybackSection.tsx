import { useEffect, useState } from 'react'
import { Monitor, Volume2 } from 'lucide-react'
import AudioQualityControls from './AudioQualityControls'
import { SettingRow, SettingsCard, Switch } from './controls'

/**
 * 播放相关：在线音质 + 任务栏快捷播控。
 *
 * 任务栏开关的状态在主进程（mini-taskbar.json），不能在前端另存一份布尔值；
 * 这里通过 mini.getEnabled / setEnabled 读写，并订阅 onEnabled，
 * 让托盘勾选、小窗 ✕ 与设置页三处始终一致。
 */
export default function PlaybackSection() {
  const isDesktop = typeof window !== 'undefined' && !!window.guaq?.isDesktop
  const [miniEnabled, setMiniEnabled] = useState(true)
  const [miniBusy, setMiniBusy] = useState(false)

  useEffect(() => {
    if (!isDesktop || !window.guaq) return
    let alive = true
    void window.guaq.mini
      .getEnabled()
      .then((v) => {
        if (alive) setMiniEnabled(v)
      })
      .catch(() => {
        /* 读取失败保持默认展示，开关仍可点 */
      })
    const off = window.guaq.mini.onEnabled((v) => {
      if (alive) setMiniEnabled(v)
    })
    return () => {
      alive = false
      off()
    }
  }, [isDesktop])

  const toggleMini = (next: boolean) => {
    if (!window.guaq?.mini || miniBusy) return
    setMiniBusy(true)
    void window.guaq.mini
      .setEnabled(next)
      .then((v) => setMiniEnabled(v))
      .catch(() => {
        /* 失败时保持原状态，用户可再点一次 */
      })
      .finally(() => setMiniBusy(false))
  }

  return (
    <>
      <SettingsCard
        title="在线播放音质"
        desc="决定下一首歌曲取哪一份音频文件，不会打断当前播放"
        icon={<Volume2 size={15} strokeWidth={2} />}
      >
        <AudioQualityControls />
      </SettingsCard>

      <SettingsCard
        title="任务栏快捷播控"
        desc="无需唤起主界面，在任务栏显示歌词、随心切歌"
        icon={<Monitor size={15} strokeWidth={2} />}
      >
        {isDesktop ? (
          <SettingRow
            label="自动开启任务栏快捷播控"
            desc="关闭后小窗会消失，仍可从托盘菜单再次开启"
          >
            <Switch
              checked={miniEnabled}
              disabled={miniBusy}
              label="自动开启任务栏快捷播控"
              onChange={toggleMini}
            />
          </SettingRow>
        ) : (
          <p className="settings-note">
            任务栏快捷播控只在桌面端可用。网页预览没有系统任务栏，也无法创建置顶小窗。
          </p>
        )}
      </SettingsCard>
    </>
  )
}
