import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import './styles/index.css'
import './styles/components.css'
import './styles/ui.css'
import './styles/particle.css'
import './styles/settings.css'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)

// 启动探针：确认 SPA 是否真正挂载（会经 console-message 转发到主进程终端）
console.debug('[dbg] React 应用已挂载')
