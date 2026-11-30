import { useCallback, useEffect, useRef, useState } from 'react'
import { X } from 'lucide-react'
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
import UpdateBanner from './components/UpdateBanner'
import TitleBar from './components/TitleBar'
import type { View } from './components/TitleBar'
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
 * 应用骨架：视图路由 + 全局光影驱动 + 系统集成。
 *
 * 光影（--guaq-primary 等）随当前歌曲封面取色变化；--guaq-pulse 改为读真实
 * 频谱能量，播放时整页光影随鼓点呼吸，停止播放时自然回落。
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
  } = usePlayer()

  // ── 云账号 + 听歌时长上报 ──
  // 上报只在登录后启动（useCloudSync 内部判断），未登录时整个播放器行为与之前完全一致。
  const account = useAccount()
  // 收藏/歌单数量随资料行上报，后台因此能直接看到「谁收藏了多少」，
  // 不必去解析那份可能从没备份过的 guaq_blobs
  const sync = useCloudSync({
    loggedIn: account.state.loggedIn,
    favoritesCount: favorites.length,
    playlistsCount: playlists.length,
  })

  // 版本检查：启动 3 秒后查一次静态站点上的 version.json（不碰云开发、不计资源点）。
  // 没有新版或查不到都返回空，横幅自己决定要不要露出来。
  const update = useUpdate()

  /**
   * 本次运行临时放行标记（不持久化）。
   * 只在云端不可达、用户主动选择「先离线使用」时置位，进程重启后自动失效 ——
   * 它解决的是「断网别把人锁在门外」，不是给登录留后门。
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
  // 不把 settings 本身记进去，否则在设置页里点返回会原地不动。
  useEffect(() => {
    if (view !== 'settings') lastViewRef.current = view
  }, [view])

  // ── 系统托盘状态同步：切歌/暂停时刷新托盘菜单和 tooltip ──
  // Web 预览无主进程，window.guaq 不存在，直接跳过。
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

  // ── 外观偏好：歌词主题 + 背景模式（实现见 useAppearance）。
  // 状态放在 App：背景是整页层级，播放页浮层与设置页都要读写同一份状态。 ──
  const { appearance, setLyricTheme, setBgMode, setCustomBg, setBgGlass } = useAppearance()

  const openSettings = useCallback(() => setView('settings'), [])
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

  const total = duration || currentSong?.duration || 0

  // ── 快捷键：输入框聚焦时全部让位，避免打字触发切歌（实现见 useGlobalShortcuts） ──
  // 用 useCallback 包一层（依赖空数组）：否则每次播放状态变化都会让
  // useGlobalShortcuts 重挂 keydown 监听
  const toggleParticle = useCallback(() => {
    setView((v) => (v === 'particle' ? 'now' : 'particle'))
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

  // ── Media Session：把封面/歌名/上一曲/下一曲交给系统媒体控制（实现见 useMediaSession） ──
  useMediaSession({ currentSong, playing, play, pause, prev, next })

  // ── 桌面歌词浮窗推送在 DesktopLyricBridge 内：桥组件单独订阅 250ms 高频进度，
  // App 主体不跟随进度重渲染。 ──
  return (
    // data-view 供 CSS 判断「当前是不是全窗沉浸视图」（粒子空间）：
    // 背景层是 fixed 铺满整窗的，而粒子空间只在 .app-main 内铺黑底，
    // 页眉（.titlebar）本身没有背景 —— 没有这个标记时，标题栏会直接透出
    // 自定义/封面背景，与下方的黑底舞台形成断层（详见 particle.css）。
    <div className="app" data-view={gateActive ? 'now' : view}>
      <GuaqBackground mode={appearance.bgMode} customBg={appearance.customBg} />
      <TitleBar
        view={view}
        onView={setView}
        onSettings={openSettings}
        gate={gateActive}
        accountReady={account.state.ready}
        loggedIn={account.state.loggedIn}
        onAccount={() => setAccountOpen(true)}
      />
      <DesktopLyricBridge />
      {/* 任务栏快捷播控：把歌名/歌词/播控态推给常驻小窗，并接收其指令 */}
      <MiniTaskbarBridge />
      {/* 全局播放状态条：起播进度 / 取消 / 失败 / 已跳过。
          挂在 TitleBar 之外、所有页面之上 —— 它要能在搜索页、日推页起播失败时
          被看见（历史问题：提示只在「正在播放」页渲染，其它页等于没反馈）。 */}
      <PlaybackStatus />
      {/* 新版本提示：底部浮层，不进文档流（与 PlaybackStatus 同一套定位策略） */}
      <UpdateBanner update={update} />
      <main className="app-main">
        {/* 视图内容包在 ErrorBoundary 内：单个页面渲染异常只降级该区域，
            不再让整棵树卸载成白屏。TitleBar / 背景 / 歌词桥留在外层，
            保证出错时导航仍可用（用户能切走或重载）。 */}
        <ErrorBoundary>
          {/* 门禁：未登录时整块主界面都不挂载。这不只是「挡住入口」——
              不挂载意味着取源、每日推荐、统计巡检这些副作用一个都不会跑，
              未登录状态下不会白耗流量和免费额度。 */}
          {gateActive ? (
            <LoginGate account={account} onOffline={() => setOfflineBypass(true)} />
          ) : (
            <>
              {/* 粒子空间是「正在播放」的子模式：只在 .app-main 内铺满，不覆盖 TitleBar */}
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
            </>
          )}
        </ErrorBoundary>
      </main>

      {/* 网页端登录/注册弹窗：复用启动门禁的同一套表单与校验，避免两处规则漂移。
          桌面端由 gateActive 覆盖整块主界面，永远不会走到这里。 */}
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
