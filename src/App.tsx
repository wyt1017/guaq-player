import { useCallback, useEffect, useRef, useState } from 'react'
import type { MouseEvent as ReactMouseEvent } from 'react'
import { Headphones, X } from 'lucide-react'
import { usePlayer } from './hooks/usePlayer'
import { useCoverPalette } from './hooks/useCoverPalette'
import { useGlobalShortcuts } from './hooks/useGlobalShortcuts'
import { useMediaSession } from './hooks/useMediaSession'
import { usePulse } from './hooks/usePulse'
import { useAppearance } from './hooks/useAppearance'
import DesktopLyricBridge from './components/DesktopLyricBridge'
import MiniTaskbarBridge from './components/MiniTaskbarBridge'
import ErrorBoundary from './components/ErrorBoundary'
import GuaqBackground from './components/GuaqBackground'
import PlaybackStatus from './components/PlaybackStatus'
import SaveHealthBanner from './components/SaveHealthBanner'
import UpdateBanner from './components/UpdateBanner'
import AppNav from './components/AppNav'
import PlayerBar from './components/PlayerBar'
import WindowControls from './components/WindowControls'
import type { View } from './components/View'
import NowPlaying from './components/NowPlaying'
import SearchPage from './components/SearchPage'
import RankingPage from './components/RankingPage'
import Sidebar from './components/Sidebar'
import LikesPage from './components/LikesPage'
import StatsPage from './components/StatsPage'
import DailyPage from './components/DailyPage'
import ParticleSpace from './components/ParticleSpace'
import LoginGate from './components/LoginGate'
import SettingsPage from './components/SettingsPage'
import type { SettingsTab } from './components/settings/types'
import { useAccount } from './hooks/useAccount'
import { useCloudSync } from './hooks/useCloudSync'
import { useUpdate } from './hooks/useUpdate'

const LS_VIEW = 'guaq.view'

function loadView(): View {
  try {
    const v = localStorage.getItem(LS_VIEW)
    if (
      v === 'now' ||
      v === 'daily' ||
      v === 'search' ||
      v === 'rank' ||
      v === 'queue' ||
      v === 'likes' ||
      v === 'stats' ||
      v === 'settings'
    )
      return v
  } catch {
    /* 隐私模式等场景忽略 */
  }
  return 'now'
}

/**
 * 应用外壳：左导航 + 主内容区 + 底部常驻播放条（粒子空间为整窗沉浸模式）。
 *
 * 光影（--guaq-primary 等）随当前歌曲封面取色变化；--guaq-pulse 读真实
 * 频谱能量，播放时整页光影随鼓点呼吸，停止播放时自然回落。
 *
 * 登录门禁（gateActive）下仍保留品牌与窗口控件顶栏，其余主界面不挂载：
 * 取源、每日推荐、统计巡检这些副作用一个都不会跑，也不会把用户困成无法关窗。
 */
export default function App() {
  const [view, setView] = useState<View>(loadView)
  /** 设置页当前分类：从统计页入口可直达「账号与数据」，其余情况保留上次选择 */
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('playback')
  /** 设置页返回目标：进入设置前所在的页面（不把设置本身记进去） */
  const lastViewRef = useRef<View>('now')
  const {
    currentSong,
    playing,
    duration,
    volume,
    toggle,
    play,
    pause,
    next,
    prev,
    seek,
    setVolume,
    toggleFavorite,
    favorites,
    playlists,
    queue,
  } = usePlayer()

  // ── 云账号 + 听歌时长上报 ──
  // 上报只在登录后启动（useCloudSync 内部判断），未登录时整个播放器行为与之前完全一致。
  const account = useAccount()
  const sync = useCloudSync({
    loggedIn: account.state.loggedIn,
    favoritesCount: favorites.length,
    playlistsCount: playlists.length,
  })

  // 版本检查：启动 3 秒后查一次静态站点上的 version.json（不碰云开发、不计资源点）。
  const update = useUpdate()

  /**
   * 本次运行临时放行标记（不持久化）。
   * 只在云端不可达、用户主动选择「先离线使用」时置位，进程重启后自动失效。
   */
  const [offlineBypass, setOfflineBypass] = useState(false)

  /** 网页端的登录/注册弹窗（桌面端走启动门禁，不会用到它） */
  const [accountOpen, setAccountOpen] = useState(false)

  // 门禁只在「强制登录 且 明确未登录」时生效：
  //  - 桌面端 enforced=true：未登录时不挂载主界面（见下方注释）
  //  - 网页端 enforced=false：登录是可选能力，未登录照常使用
  //  - ready=false 是会话还没读出来的那一瞬，此时不拦也不放行（渲染留空）
  const gateActive =
    account.state.ready && account.state.enforced && !offlineBypass && !account.state.loggedIn

  // 弹窗打开时按 Esc 关闭：网页端没有窗口级事件可以兜底，必须自己监听
  useEffect(() => {
    if (!accountOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setAccountOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [accountOpen])

  useEffect(() => {
    try {
      // 'particle' 是临时模式，'settings' 是配置目的地，都不跨启动恢复 ——
      // 直接存 'now'，否则上次在粒子空间/设置页退出，下次启动会落在非播放页
      localStorage.setItem(LS_VIEW, view === 'particle' || view === 'settings' ? 'now' : view)
    } catch {
      /* ignore */
    }
  }, [view])

  // 记录「进入设置前在哪」：设置页的返回按钮按它回退。
  useEffect(() => {
    if (view !== 'settings') lastViewRef.current = view
  }, [view])

  // ── 系统托盘状态同步：切歌/暂停时刷新托盘菜单和 tooltip ──
  useEffect(() => {
    if (!window.guaq?.trayUpdate) return
    window.guaq.trayUpdate({
      title: currentSong?.name ?? '',
      artist: currentSong?.artists ?? '',
      playing,
    })
  }, [currentSong, playing])

  // ── 托盘菜单命令处理：上一首/暂停继续/下一首 ──
  useEffect(() => {
    if (!window.guaq?.onTrayCommand) return
    const off = window.guaq.onTrayCommand((cmd) => {
      if (cmd === 'play-pause') toggle()
      else if (cmd === 'next') next()
      else if (cmd === 'prev') prev()
    })
    return off
  }, [toggle, next, prev])

  // ── 封面取色：随当前歌曲切换（实现见 useCoverPalette） ──
  useCoverPalette(currentSong?.cover)

  // ── 光影呼吸：--guaq-pulse 由真实频谱能量驱动（实现见 usePulse） ──
  usePulse()

  // ── 外观偏好：歌词主题 + 背景模式（实现见 useAppearance） ──
  const { appearance, setLyricTheme, setBgMode, setCustomBg, setBgGlass } = useAppearance()

  const closeSettings = useCallback(() => setView(lastViewRef.current), [])
  /** Ctrl+, 在设置页时回到进入前的页面（与返回按钮同语义） */
  const toggleSettings = useCallback(() => {
    setView((v) => (v === 'settings' ? lastViewRef.current : 'settings'))
  }, [])
  /** 统计页的「账号与云同步」入口：直达设置页对应分类 */
  const openAccountSettings = useCallback(() => {
    setSettingsTab('account')
    setView('settings')
  }, [])

  /** 侧栏账号卡片：已登录进设置「账号与数据」，未登录打开登录弹层 */
  const handleAccountEntry = useCallback(() => {
    if (account.state.loggedIn) openAccountSettings()
    else setAccountOpen(true)
  }, [account.state.loggedIn, openAccountSettings])

  const total = duration || currentSong?.duration || 0

  // ── 快捷键：输入框聚焦时全部让位，避免打字触发切歌（实现见 useGlobalShortcuts） ──
  const toggleParticle = useCallback(() => {
    setView((v) => (v === 'particle' ? 'now' : 'particle'))
  }, [])
  /** 底部队列按钮：展开队列，再次点击回到正在播放 */
  const toggleQueue = useCallback(() => {
    setView((v) => (v === 'queue' ? 'now' : 'queue'))
  }, [])

  useGlobalShortcuts({
    total,
    volume,
    currentSong,
    toggle,
    next,
    prev,
    seek,
    setVolume,
    toggleFavorite,
    onToggleParticle: toggleParticle,
    onToggleSettings: toggleSettings,
    enabled: !gateActive,
  })

  // ── Media Session：把封面/歌名/上一曲/下一曲交给系统媒体控制 ──
  useMediaSession({ currentSong, playing, play, pause, prev, next })

  /**
   * 双击空白区域最大化/还原（Windows 习惯）。自绘标题栏没有原生系统行为；
   * 交互控件、列表行、歌词面板与登录卡片上的双击不触发，避免误操作。
   */
  const handleShellDoubleClick = (e: ReactMouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement | null
    if (!target) return
    if (
      target.closest(
        'button, a, input, textarea, select, [role="button"], [role="slider"], [role="tab"], [contenteditable="true"], .ui-song-row, .gate-card, .hero-lyric, .daily-hero',
      )
    )
      return
    void window.guaq?.toggleMaximize?.()
  }

  // 桌面端才有原生窗口控件（网页端不渲染 .app-topbar，布局保持两行）
  const isDesktop = typeof window !== 'undefined' && !!window.guaq?.isDesktop

  return (
    <div
      className={`app app-shell${isDesktop ? ' is-desktop' : ''}${
        gateActive ? ' gate-shell' : ''
      }${!gateActive && playing ? ' is-playing' : ''}`}
      data-view={gateActive ? 'now' : view}
      onDoubleClick={handleShellDoubleClick}
    >
      <GuaqBackground mode={appearance.bgMode} customBg={appearance.customBg} />
      <DesktopLyricBridge />
      {/* 任务栏快捷播控：把歌名/歌词/播控态推给常驻小窗，并接收其指令 */}
      <MiniTaskbarBridge />
      {/* 全局播放状态条：起播进度 / 取消 / 失败 / 已跳过（所有页面可见） */}
      <PlaybackStatus />
      {/* 本地存档写盘失败提示：收藏/歌单/队列写失败不再静默丢失 */}
      <SaveHealthBanner />
      {/* 新版本提示：底部浮层，不进文档流 */}
      <UpdateBanner update={update} />

      {gateActive ? (
        <>
          <header className="gate-topbar">
            <div className="gate-topbar-brand">
              <span className="app-brand-mark" aria-hidden="true">
                <Headphones size={18} strokeWidth={2} />
              </span>
              <span className="app-brand-name">GUAQ</span>
            </div>
            <WindowControls className="gate-topbar-wins" />
          </header>
          <main className="app-main gate-main">
            {/* 门禁：未登录时整块主界面都不挂载，只保留品牌与窗口控件顶栏。 */}
            <ErrorBoundary>
              <LoginGate account={account} onOffline={() => setOfflineBypass(true)} />
            </ErrorBoundary>
          </main>
        </>
      ) : (
        <>
          {/* 桌面端顶部标题条：把最小化/最大化/关闭放回窗口右上角（Windows 习惯），
              整条留作窗口拖拽区（-webkit-app-region: drag），按钮自身 no-drag */}
          <header className="app-topbar">
            <WindowControls className="app-wins" />
          </header>
          {view !== 'particle' && (
            <AppNav
              view={view}
              onView={setView}
              queueCount={queue.length}
              favCount={favorites.length}
              account={account.state}
              sync={sync}
              onAccount={handleAccountEntry}
            />
          )}

          <main className="app-main">
            {/* 视图内容包在 ErrorBoundary 内：单个页面渲染异常只降级该区域，
                不再让整棵树卸载成白屏；导航与底部播放条仍留在外层。 */}
            <ErrorBoundary>
              {/* 粒子空间是「正在播放」的子模式：整窗沉浸，由它自己的返回按钮退出 */}
              {view === 'particle' && <ParticleSpace onExit={() => setView('now')} />}
              {view === 'now' && (
                <NowPlaying
                  lyricTheme={appearance.lyricTheme}
                  bgMode={appearance.bgMode}
                  onLyricTheme={setLyricTheme}
                  onBgMode={setBgMode}
                  customBg={appearance.customBg}
                  onCustomBg={setCustomBg}
                  bgGlass={appearance.bgGlass}
                  onBgGlass={setBgGlass}
                  onOpenParticle={() => setView('particle')}
                  onOpenSearch={() => setView('search')}
                />
              )}
              {view === 'search' && <SearchPage />}
              {view === 'daily' && <DailyPage />}
              {view === 'rank' && <RankingPage />}
              {view === 'queue' && <Sidebar onOpenSearch={() => setView('search')} />}
              {view === 'likes' && <LikesPage onOpenSearch={() => setView('search')} />}
              {view === 'stats' && <StatsPage onOpenSettings={openAccountSettings} />}
              {view === 'settings' && (
                <SettingsPage
                  tab={settingsTab}
                  onTab={setSettingsTab}
                  onBack={closeSettings}
                  lyricTheme={appearance.lyricTheme}
                  bgMode={appearance.bgMode}
                  customBg={appearance.customBg}
                  bgGlass={appearance.bgGlass}
                  onLyricTheme={setLyricTheme}
                  onBgMode={setBgMode}
                  onCustomBg={setCustomBg}
                  onBgGlass={setBgGlass}
                  account={account}
                  sync={sync}
                  favorites={favorites}
                  playlists={playlists}
                  onOpenAccount={() => setAccountOpen(true)}
                />
              )}
            </ErrorBoundary>
          </main>

          {view !== 'particle' && (
            <PlayerBar
              onView={setView}
              queueActive={view === 'queue'}
              onToggleQueue={toggleQueue}
            />
          )}
        </>
      )}

      {/* 网页端登录/注册弹窗：复用启动门禁的同一套表单与校验，避免两处规则漂移。 */}
      {accountOpen && !gateActive && (
        <div className="gate-modal" role="dialog" aria-modal="true" aria-label="登录或注册">
          <div className="gate-modal-backdrop" onClick={() => setAccountOpen(false)} />
          <div className="gate-modal-card">
            <button
              type="button"
              className="gate-modal-close"
              aria-label="关闭"
              onClick={() => setAccountOpen(false)}
            >
              <X size={16} strokeWidth={1.8} />
            </button>
            <LoginGate account={account} onOffline={() => setAccountOpen(false)} />
          </div>
        </div>
      )}
    </div>
  )
}
