import { useLayoutEffect, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import {
  BarChart3,
  Disc3,
  Headphones,
  Heart,
  ListMusic,
  MoreHorizontal,
  Search,
  Settings,
  Sparkles,
  Trophy,
} from 'lucide-react'
import type { AccountState } from '../hooks/useAccount'
import type { CloudSyncState } from '../hooks/useCloudSync'
import type { View } from './View'
import NavItem from './ui/NavItem'

interface AppNavProps {
  view: View
  onView: (v: View) => void
  queueCount: number
  favCount: number
  account: AccountState
  sync: CloudSyncState
  /** 打开账号面板（桌面已登录跳设置分类；网页未登录打开登录弹层） */
  onAccount: () => void
}

/** 把同步时间压成一句短状态，避免侧栏出现长串时间戳 */
function syncLabel(account: AccountState, sync: CloudSyncState): string {
  if (!account.ready) return '正在读取账号…'
  if (!account.loggedIn) return '未登录 · 数据仅存本机'
  if (sync.lastError) return '同步失败 · 点击查看'
  if (!sync.lastPushAt) return '已登录 · 等待首次同步'
  const diff = Date.now() - sync.lastPushAt
  if (diff < 60_000) return '已同步 · 刚刚'
  const mins = Math.floor(diff / 60_000)
  if (mins < 60) return `已同步 · ${mins} 分钟前`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `已同步 · ${hours} 小时前`
  return `已同步 · ${Math.floor(hours / 24)} 天前`
}

/**
 * 左侧主导航（232px，窄窗折叠为 72px 纯图标栏）。
 *
 * 激活高亮底只有一层 `.app-nav-pill`：通过测量当前激活项在列表中的纵向偏移，
 * 用 transform 滑到目标位置。不要给每个导航项各写一套 `.on` 背景 —— 那样切换
 * 时是硬跳，也会出现「同一页面两套高亮色」的漂移。
 */
export default function AppNav({
  view,
  onView,
  queueCount,
  favCount,
  account,
  sync,
  onAccount,
}: AppNavProps) {
  // 粒子空间是「正在播放」的子模式：仍然高亮正在播放
  const activeView: View = view === 'particle' ? 'now' : view
  const listRef = useRef<HTMLDivElement>(null)
  const [pill, setPill] = useState<{ top: number; height: number; show: boolean }>({
    top: 0,
    height: 42,
    show: false,
  })

  useLayoutEffect(() => {
    const list = listRef.current
    if (!list) return

    const measure = () => {
      const active = list.querySelector<HTMLElement>('.app-nav-item.on')
      if (!active) {
        setPill((prev) => (prev.show ? { ...prev, show: false } : prev))
        return
      }
      const top = active.offsetTop
      const height = active.offsetHeight
      setPill((prev) =>
        prev.show && prev.top === top && prev.height === height
          ? prev
          : { top, height, show: true },
      )
    }

    measure()
    // 折叠/展开、窗口缩放都会改变标签与导航项的纵向位置，必须重新测量
    const ro = new ResizeObserver(measure)
    ro.observe(list)
    return () => ro.disconnect()
  }, [activeView])

  const pillStyle: CSSProperties = {
    height: pill.height,
    transform: `translateY(${pill.top}px)`,
    opacity: pill.show ? 1 : 0,
  }

  const displayName = account.loggedIn ? account.username || '已登录' : '本地模式'
  const avatarText = (account.loggedIn ? account.username || 'G' : 'G')
    .trim()
    .charAt(0)
    .toUpperCase()
  const syncSub = syncLabel(account, sync)
  const hasQueueBadge = queueCount > 0
  const hasFavBadge = favCount > 0

  return (
    <aside className="app-nav" aria-label="主导航">
      <div className="app-brand">
        <span className="app-brand-mark" aria-hidden="true">
          <Headphones size={20} strokeWidth={2} />
        </span>
        <span className="app-brand-text">
          <span className="app-brand-name">GUAQ</span>
          <span className="app-brand-sub">LIQUID MUSIC</span>
        </span>
      </div>

      <div className="app-nav-scroll">
        <div className="app-nav-list" ref={listRef}>
          <span className="app-nav-pill" style={pillStyle} aria-hidden="true" />

          <div className="app-nav-label">探索</div>
          <NavItem
            icon={<Disc3 size={18} strokeWidth={1.9} />}
            label="正在播放"
            active={activeView === 'now'}
            onClick={() => onView('now')}
          />
          <NavItem
            icon={<Sparkles size={18} strokeWidth={1.9} />}
            label="每日推荐"
            active={activeView === 'daily'}
            onClick={() => onView('daily')}
          />
          <NavItem
            icon={<Search size={18} strokeWidth={1.9} />}
            label="搜索"
            active={activeView === 'search'}
            onClick={() => onView('search')}
          />
          <NavItem
            icon={<Trophy size={18} strokeWidth={1.9} />}
            label="排行榜"
            active={activeView === 'rank'}
            onClick={() => onView('rank')}
          />

          <div className="app-nav-label">我的</div>
          <NavItem
            icon={<ListMusic size={18} strokeWidth={1.9} />}
            label="播放队列"
            active={activeView === 'queue'}
            badge={hasQueueBadge ? queueCount : undefined}
            onClick={() => onView('queue')}
          />
          <NavItem
            icon={<Heart size={18} strokeWidth={1.9} />}
            label="我的收藏"
            active={activeView === 'likes'}
            badge={hasFavBadge ? favCount : undefined}
            onClick={() => onView('likes')}
          />
          <NavItem
            icon={<BarChart3 size={18} strokeWidth={1.9} />}
            label="听歌统计"
            active={activeView === 'stats'}
            onClick={() => onView('stats')}
          />

          <div className="app-nav-spacer" />

          <NavItem
            icon={<Settings size={18} strokeWidth={1.9} />}
            label="设置"
            active={activeView === 'settings'}
            onClick={() => onView('settings')}
          />
        </div>
      </div>

      <div className="app-nav-foot">
        <button
          type="button"
          className="app-account"
          title={syncSub}
          aria-label={`账号：${displayName}，${syncSub}`}
          onClick={onAccount}
        >
          <span className="app-account-avatar" aria-hidden="true">
            {avatarText}
          </span>
          <span className="app-account-meta">
            <span className="app-account-name">{displayName}</span>
            <span className={`app-account-sub${sync.lastError ? ' is-error' : ''}`}>{syncSub}</span>
          </span>
          <span className="app-account-more" aria-hidden="true">
            <MoreHorizontal size={16} strokeWidth={2} />
          </span>
        </button>

        <div className="app-nav-note" aria-hidden="true">
          <i />
          <span>{account.loggedIn ? '数据已接入云端同步' : '数据保存在本机'}</span>
        </div>
      </div>
    </aside>
  )
}
