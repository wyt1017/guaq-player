import { useEffect, useState } from 'react'
import { Blend, Monitor, Moon, Volume2 } from 'lucide-react'
import AudioQualityControls from './AudioQualityControls'
import { SettingRow, SettingsCard, Switch } from './controls'
import { SLEEP_TIMER_PRESETS, useSleepTimer } from '../../hooks/useSleepTimer'
import { CROSSFADE_MAX, CROSSFADE_MIN, useCrossfade } from '../../hooks/useCrossfade'

/** 秒 → m:ss（与播放页 formatTime 同一口径，非有限值回退 0:00） */
function fmtRemain(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '0:00'
  const m = Math.floor(sec / 60)
  const s = Math.floor(sec % 60)
  return `${m}:${s.toString().padStart(2, '0')}`
}

/**
 * 播放相关：在线音质 + 睡眠定时 + 歌曲间淡入淡出 + 任务栏快捷播控。
 *
 * 任务栏开关的状态在主进程（mini-taskbar.json），不能在前端另存一份布尔值；
 * 这里通过 mini.getEnabled / setEnabled 读写，并订阅 onEnabled，
 * 让托盘勾选、小窗 ✕ 与设置页三处始终一致。
 */
export default function PlaybackSection() {
  const isDesktop = typeof window !== 'undefined' && !!window.guaq?.isDesktop
  const [miniEnabled, setMiniEnabled] = useState(true)
  const [miniBusy, setMiniBusy] = useState(false)

  const { active: sleepActive, remaining, setSleepTimer, cancelSleepTimer } = useSleepTimer()
  const { seconds: crossfade, setCrossfade } = useCrossfade()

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
        title="睡眠定时"
        desc="到点自动暂停；最后 30 秒音量线性降到 0，不会突然静音"
        icon={<Moon size={15} strokeWidth={2} />}
      >
        {sleepActive ? (
          <SettingRow
            label={`剩余 ${fmtRemain(remaining)}`}
            desc="定时期间可正常切歌、调音量；重启应用后定时自动失效"
          >
            <button type="button" className="seg" onClick={cancelSleepTimer}>
              取消定时
            </button>
          </SettingRow>
        ) : (
          <div className="lyric-field">
            <label>定时停止播放</label>
            <div className="lyric-btnrow wrap">
              {SLEEP_TIMER_PRESETS.map((m) => (
                <button key={m} type="button" className="seg" onClick={() => setSleepTimer(m)}>
                  {m} 分钟
                </button>
              ))}
            </div>
          </div>
        )}
      </SettingsCard>

      <SettingsCard
        title="歌曲间淡入淡出"
        desc="旧歌淡出到 0 后换源，新歌再用同样时长淡入——不是两路同时响的交叉淡化"
        icon={<Blend size={15} strokeWidth={2} />}
      >
        <div className="lyric-field">
          <label>
            过渡时长{' '}
            <em className="fx-speed-hint">
              {crossfade <= 0 ? '关闭' : `${crossfade.toFixed(1)} 秒`}
            </em>
          </label>
          <input
            type="range"
            min={CROSSFADE_MIN}
            max={CROSSFADE_MAX}
            step={0.5}
            value={crossfade}
            aria-label="歌曲间淡入淡出时长（秒），0 为关闭"
            onChange={(e) => setCrossfade(Number(e.target.value))}
          />
          <p className="settings-note">
            开启后当前曲最后这段时间会逐渐变轻。若下一首恰好取不到音源而自动跳歌，
            那几秒会没有声音——介意的话保持关闭。
          </p>
        </div>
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
