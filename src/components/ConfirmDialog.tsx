import { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { AlertTriangle } from 'lucide-react'

export interface ConfirmOptions {
  title: string
  /** 逐条说明「会发生什么」。比一句“确定吗”有用得多 —— 用户需要知道后果才能做判断 */
  lines: string[]
  confirmText?: string
  cancelText?: string
  /** 危险操作：图标与确认按钮转为警示色 */
  danger?: boolean
}

interface ConfirmDialogProps {
  opts: ConfirmOptions
  onSettle: (value: boolean) => void
}

/**
 * 确认弹窗本体（纯展示 + 交互，不持有业务状态）。
 * 状态与 Promise 包装在 hooks/useConfirm 里 —— 组件和 hook 分文件导出，
 * 否则 react-refresh 的 Fast Refresh 会因「同一文件混合导出」而失效。
 */
export default function ConfirmDialog({ opts, onSettle }: ConfirmDialogProps) {
  const cancelRef = useRef<HTMLButtonElement>(null)
  const { title, lines, confirmText = '确定', cancelText = '取消', danger = false } = opts

  // 初始焦点落在「取消」上：危险操作里，误按回车应该什么也不做
  useEffect(() => {
    cancelRef.current?.focus()
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onSettle(false)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onSettle])

  // 必须走 portal 挂到 body：祖先上有 backdrop-filter（glass-soft / glass-float）
  // 的元素会建立 containing block，让 position:fixed 相对它定位 ——
  // 那样遮罩只会盖住那张卡片，而不是整个窗口。
  return createPortal(
    <div
      className="confirm-mask"
      // 点遮罩等于取消；卡片内部的点击由 target 判断拦住
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onSettle(false)
      }}
    >
      <div className="confirm-card glass-float" role="dialog" aria-modal="true" aria-label={title}>
        <div className={`confirm-head${danger ? ' danger' : ''}`}>
          {danger && <AlertTriangle size={16} strokeWidth={2} aria-hidden="true" />}
          <h3 className="confirm-title">{title}</h3>
        </div>

        {lines.length > 0 && (
          <ul className="confirm-lines">
            {lines.map((t) => (
              <li key={t}>{t}</li>
            ))}
          </ul>
        )}

        <div className="confirm-actions">
          <button
            ref={cancelRef}
            type="button"
            className="account-btn ghost"
            onClick={() => onSettle(false)}
          >
            {cancelText}
          </button>
          <button
            type="button"
            className={`account-btn${danger ? ' danger' : ' primary'}`}
            onClick={() => onSettle(true)}
          >
            {confirmText}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}
