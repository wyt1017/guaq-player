// 新版本提示横幅。
//
// 定位沿用 .playback-status 的做法：**底部居中的浮层**，不进文档流。
// 理由同那条注释 —— 搜索页的输入框顶在标题栏下沿，任何「贴顶的横幅」都会压住它；
// 而底部是各页面的留白区，浮一下不挡操作，也不会改变任何页面的高度计算。
//
// 内容只做三件事：告诉用户有新版本、给一句更新说明、给一个下载按钮。
// 不在这里做下载进度、不做静默安装 —— 下载与安装交给系统浏览器和 NSIS，
// 应用只负责把用户送到正确的地址。
import { useState } from 'react'
import { Download, X } from 'lucide-react'
import type { UpdateState } from '../hooks/useUpdate'

interface UpdateBannerProps {
  update: UpdateState
}

export default function UpdateBanner({ update }: UpdateBannerProps) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const info = update.check
  if (!update.visible || !info) return null

  const { current, latest } = info
  // 说明只展示前 3 行：清单里的 notes 可能是整段更新日志，浮层放不下
  const notes = latest.notes
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 3)

  const onDownload = async () => {
    setBusy(true)
    setError('')
    try {
      const res = await update.download()
      if (!res.ok) setError(res.error ?? '打开下载页失败')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="update-banner" role="status" aria-live="polite">
      <div className="ub-head">
        <span className="ub-badge">新版本</span>
        <b className="ub-ver">{latest.version}</b>
        <span className="ub-from">当前 {current}</span>
        {!latest.force && (
          <button type="button" className="ub-close" onClick={update.dismiss} aria-label="稍后再说">
            <X size={13} strokeWidth={2} />
          </button>
        )}
      </div>

      {notes.length > 0 && (
        <ul className="ub-notes">
          {notes.map((line, i) => (
            <li key={i}>{line}</li>
          ))}
        </ul>
      )}

      {latest.force && <p className="ub-force">此版本为强制更新，建议尽快升级</p>}
      {error && <p className="ub-error">{error}</p>}

      <div className="ub-actions">
        <button type="button" className="ub-dl" onClick={onDownload} disabled={busy}>
          <Download size={13} strokeWidth={2} />
          {busy ? '正在打开…' : '下载安装包'}
        </button>
        {!latest.force && (
          <button type="button" className="ub-later" onClick={update.dismiss}>
            稍后
          </button>
        )}
      </div>
    </div>
  )
}
