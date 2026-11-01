import { useCallback, useEffect, useState } from 'react'
import { usePlayer } from './hooks/usePlayer'
import { useCoverPalette } from './hooks/useCoverPalette'
import { useGlobalShortcuts } from './hooks/useGlobalShortcuts'
import { useMediaSession } from './hooks/useMediaSession'
import { usePulse } from './hooks/usePulse'
import { useAppearance } from './hooks/useAppearance'
import DesktopLyricBridge from './components/DesktopLyricBridge'
import ErrorBoundary from './components/ErrorBoundary'
import GuaqBackground from './components/GuaqBackground'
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
import { useAccount } from './hooks/useAccount'
import { useCloudSync } from './hooks/useCloudSync'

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
      v === 'stats'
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

  /**
   * 本次运行临时放行标记（不持久化）。
   * 只在云端不可达、用户主动选择「先离线使用」时置位，进程重启后自动失效 ——
   * 它解决的是「断网别把人锁在门外」，不是给登录留后门。
   */
  const [offlineBypass, setOfflineBypass] = useState(false)

  // 门禁只在「有云能力 且 明确未登录」时生效：
  //  - Web 预览没有主进程，available=false，不拦（否则浏览器里根本进不去）
  //  - ready=false 是会话还没读出来的那一瞬，此时不拦也不放行（渲染留空）
  const gateActive =
    account.state.ready && account.state.available && !account.state.loggedIn && !offlineBypass

  useEffect(() => {
    try {
      // 'particle' 是临时模式，不跨启动恢复 —— 直接存 'now'，
      // 否则上次在粒子空间退出应用，下次启动会在无歌状态直接进去
      localStorage.setItem(LS_VIEW, view === 'particle' ? 'now' : view)
    } catch {
      /* ignore */
    }
  }, [view])

  // ── 封面取色：随当前歌曲切换（实现见 useCoverPalette） ──
  useCoverPalette(currentSong?.cover)

  // ── 光影呼吸：--guaq-pulse 由真实频谱能量驱动（实现见 usePulse） ──
  usePulse()

  // ── 外观偏好：歌词主题 + 背景模式（实现见 useAppearance）。
  // 状态放在 App：背景是整页层级，且设置入口在播放页，需要跨组件共享。 ──
  const { appearance, setLyricTheme, setBgMode, setCustomBg, setBgGlass } = useAppearance()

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
      <TitleBar view={view} onView={setView} gate={gateActive} />
      <DesktopLyricBridge />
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
                />
              )}
              {view === 'search' && <SearchPage />}
              {view === 'daily' && <DailyPage />}
              {view === 'rank' && <RankingPage />}
              {view === 'queue' && <Sidebar />}
              {view === 'likes' && <LikesPage />}
              {view === 'stats' && <StatsPage account={account} sync={sync} />}
            </>
          )}
        </ErrorBoundary>
      </main>
    </div>
  )
}
