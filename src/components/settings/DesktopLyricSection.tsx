import { useEffect, useState } from 'react'
import { Captions, RotateCcw, Type } from 'lucide-react'
import { resetLyricPrefs, useLyricPrefs } from '../../hooks/useLyricPrefs'
import LyricStyleControls from './LyricStyleControls'
import { SettingRow, SettingsCard, Switch } from './controls'

/**
 * 桌面歌词：显示开关 + 样式预览 + 字号/配色/译文/校准。
 *
 * 显示状态必须读主进程浮窗的真实可见性，不能只维护前端布尔值：
 * 用户可能用 Ctrl+Shift+L 或底部播放条的桌面歌词按钮把浮窗打开/关掉。
 * 主进程在每次显示/隐藏后推送 lyric:visible，这里订阅回显。
 */
export default function DesktopLyricSection() {
  const { lyricPrefs, applyLyricPrefs } = useLyricPrefs()
  const isDesktop = typeof window !== 'undefined' && !!window.guaq?.isDesktop
  const [visible, setVisible] = useState(false)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!isDesktop || !window.guaq) return
    let alive = true
    void window.guaq
      .lyricGetVisible()
      .then((v) => {
        if (alive) setVisible(v)
      })
      .catch(() => {
        /* 读取失败保持关闭展示，开关仍可点 */
      })
    const off = window.guaq.onLyricVisible((v) => {
      if (alive) setVisible(v)
    })
    return () => {
      alive = false
      off()
    }
  }, [isDesktop])

  const toggleVisible = (next: boolean) => {
    if (!window.guaq || busy) return
    setBusy(true)
    void window.guaq
      .lyricSetVisible(next)
      .then((v) => setVisible(v))
      .catch(() => {
        /* 失败时保持原状态，用户可再点一次 */
      })
      .finally(() => setBusy(false))
  }

  if (!isDesktop) {
    return (
      <SettingsCard
        title="桌面歌词"
        desc="独立于主窗口的置顶歌词条"
        icon={<Captions size={15} strokeWidth={2} />}
      >
        <p className="settings-note">
          桌面歌词只在桌面端可用。网页预览没有独立浮窗，也无法置顶或鼠标穿透。
        </p>
      </SettingsCard>
    )
  }

  return (
    <>
      <SettingsCard
        title="桌面歌词"
        desc="独立于主窗口的置顶歌词条，锁定后可鼠标穿透"
        icon={<Captions size={15} strokeWidth={2} />}
      >
        <SettingRow label="显示桌面歌词" desc="与 Ctrl+Shift+L 以及底部播放条按钮保持同步">
          <Switch checked={visible} disabled={busy} label="显示桌面歌词" onChange={toggleVisible} />
        </SettingRow>

        {/* 样式预览：用真实字号与主/次句颜色渲染，改滑杆/色块立刻可见 */}
        <div className="lyric-preview" aria-label="桌面歌词样式预览">
          {lyricPrefs.mode === 'double' && (
            <p className="lp-line dim" style={{ color: lyricPrefs.dim }}>
              上一句歌词示例
            </p>
          )}
          <p
            className="lp-line cur"
            style={{ color: lyricPrefs.cur, fontSize: lyricPrefs.fontSize }}
          >
            当前句歌词示例
          </p>
          {lyricPrefs.showTrans && (
            <p className="lp-line trans" style={{ color: lyricPrefs.dim }}>
              Translation preview
            </p>
          )}
          {lyricPrefs.mode === 'double' && (
            <p className="lp-line dim" style={{ color: lyricPrefs.dim }}>
              下一句歌词示例
            </p>
          )}
        </div>
        <p className="settings-note">
          预览只示意字号与主/次句配色，实际歌词内容以播放中的歌曲为准。
        </p>
      </SettingsCard>

      <SettingsCard
        title="歌词样式"
        desc="改动会立即同步到浮窗；参数随账号偏好备份"
        icon={<Type size={15} strokeWidth={2} />}
        foot={
          <button type="button" className="seg settings-reset" onClick={resetLyricPrefs}>
            <RotateCcw size={13} strokeWidth={2} />
            恢复默认样式
          </button>
        }
      >
        <LyricStyleControls prefs={lyricPrefs} onApply={applyLyricPrefs} />
      </SettingsCard>
    </>
  )
}
