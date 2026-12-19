import { Minus, Square, X } from 'lucide-react'

/**
 * 桌面端窗口控件（最小化 / 最大化 / 关闭）。
 *
 * 旧的顶栏 TitleBar 已移除，但窗口控件必须在主界面与登录门禁（LoginGate）下
 * 都可见可点 —— 否则未登录时用户只剩任务管理器一条路可走。现在主界面把本组件
 * 放进顶部标题条（.app-topbar，右上角），门禁态放进 .gate-topbar。
 */
export default function WindowControls({ className }: { className?: string }) {
  const guaq = typeof window !== 'undefined' ? window.guaq : undefined
  if (!guaq?.isDesktop) return null

  return (
    <div className={`win-ctrls${className ? ` ${className}` : ''}`} aria-label="窗口控制">
      <button type="button" title="最小化" aria-label="最小化" onClick={() => void guaq.minimize()}>
        <Minus size={15} strokeWidth={1.6} />
      </button>
      <button
        type="button"
        title="最大化 / 还原"
        aria-label="最大化或还原"
        onClick={() => void guaq.toggleMaximize()}
      >
        <Square size={12} strokeWidth={1.8} />
      </button>
      <button
        type="button"
        className="close"
        title="关闭"
        aria-label="关闭"
        onClick={() => void guaq.close()}
      >
        <X size={16} strokeWidth={1.6} />
      </button>
    </div>
  )
}
