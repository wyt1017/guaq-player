import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { installStatsLifecycleFlush } from './lib/playStats'
import './styles/index.css'
import './styles/components.css'
import './styles/ui.css'
import './styles/particle.css'
import './styles/settings.css'
import './styles/shell.css'

// 听歌统计退出保护：关窗口/刷新/最小化/周期兜底时把活跃收听段提前结算落盘，
// 避免「一路听到关应用，这一段秒数只活在内存里」。必须在挂载前装好（只装一次）。
installStatsLifecycleFlush()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)

// 启动探针：确认 SPA 是否真正挂载（会经 console-message 转发到主进程终端）
console.debug('[dbg] React 应用已挂载')
