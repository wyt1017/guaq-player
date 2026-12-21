// 本地存档写盘失败时的全局提示条（数据丢失审计 R-04）。
//
// 原先 persistence.save() 失败只 console.warn 一次，界面照常显示成功，
// 用户重启后才发现刚加的收藏/歌单/队列没保存。现在失败会把最新值暂存在
// 内存 + sessionStorage 并每 30 秒重试；这个组件只负责把状态摆到所有页面可见处，
// 并给一个「立即重试」按钮。
import { useSyncExternalStore } from 'react'
import { AlertTriangle } from 'lucide-react'
import Notice from './ui/Notice'
import Button from './ui/Button'
import { flushPendingSaves, getSaveIssues, subscribeSaveIssues } from '../hooks/player/persistence'

export default function SaveHealthBanner() {
  const issues = useSyncExternalStore(subscribeSaveIssues, getSaveIssues, getSaveIssues)
  if (issues.length === 0) return null
  const labels = [...new Set(issues.map((i) => i.label))].join('、')
  return (
    <div className="save-health-banner">
      <Notice
        tone="warn"
        icon={<AlertTriangle size={15} strokeWidth={2} />}
        action={
          <Button size="sm" variant="secondary" onClick={() => flushPendingSaves()}>
            立即重试
          </Button>
        }
      >
        本地存储写入失败（可能是空间已满），{labels}{' '}
        的最新改动已暂存、正在自动重试；请先不要清理应用数据。
      </Notice>
    </div>
  )
}
