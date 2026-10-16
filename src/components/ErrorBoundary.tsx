import { Component, type ErrorInfo, type ReactNode } from 'react'

interface Props {
  children: ReactNode
}

interface State {
  error: Error | null
}

/**
 * 渲染层错误兜底。
 *
 * 为什么需要：App 主体此前没有任何 ErrorBoundary，任何一个子组件的渲染异常
 * （如脏持久化数据导致 keyOf(null) 抛 TypeError）都会让 React 卸载整棵树，
 * 界面变成白屏且无法自救——用户只能清缓存重来。
 * 这里捕获后展示可读的降级界面，并提供一个「重载」出口。
 *
 * 注意：ErrorBoundary 只能捕获**渲染期**同步错误；事件处理器 / 异步回调里的
 * 异常不会被捕获（那些由各自的 try/catch 负责）。
 */
export default class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[dbg] 渲染异常被 ErrorBoundary 捕获:', error, info.componentStack)
  }

  render(): ReactNode {
    if (!this.state.error) return this.props.children
    return (
      <div className="crash-fallback">
        <h1 className="crash-title">界面出错了</h1>
        <p className="crash-desc">
          播放器遇到一个未预期的问题，已阻止其扩散。重载后通常即可恢复。
        </p>
        <pre className="crash-detail">{this.state.error.message}</pre>
        <button className="crash-reload" onClick={() => window.location.reload()}>
          重载播放器
        </button>
      </div>
    )
  }
}
