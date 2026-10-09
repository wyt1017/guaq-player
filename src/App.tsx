import { useEffect, useRef, useState } from 'react'
import { extractPalette } from './lib/colorEngine'
import { coverUrl } from './lib/mediaUrl'
import { readEnergy, usePlayer } from './hooks/usePlayer'
import GuaqBackground from './components/GuaqBackground'
import TitleBar from './components/TitleBar'
import type { View } from './components/TitleBar'
import NowPlaying from './components/NowPlaying'
import SearchPage from './components/SearchPage'
import RankingPage from './components/RankingPage'
import Sidebar from './components/Sidebar'
import LikesPage from './components/LikesPage'
import StatsPage from './components/StatsPage'

const LS_VIEW = 'guaq.view'

function loadView(): View {
  try {
    const v = localStorage.getItem(LS_VIEW)
    if (
      v === 'now' ||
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
    currentTime,
    duration,
    volume,
    lyrics,
    toggle,
    play,
    pause,
    next,
    prev,
    seek,
    setVolume,
    toggleFavorite,
  } = usePlayer()

  useEffect(() => {
    try {
      localStorage.setItem(LS_VIEW, view)
    } catch {
      /* ignore */
    }
  }, [view])

  // ── 封面取色：随当前歌曲切换 ──
  const cover = currentSong?.cover
  useEffect(() => {
    let alive = true
    void extractPalette(coverUrl(cover)).then((p) => {
      if (!alive) return
      const s = document.documentElement.style
      s.setProperty('--guaq-primary', p.primary)
      s.setProperty('--guaq-secondary', p.secondary)
      s.setProperty('--guaq-accent', p.accent)
      s.setProperty('--guaq-base', p.base)
    })
    return () => {
      alive = false
    }
  }, [cover])

  // ── 光影呼吸：--guaq-pulse 由真实频谱能量驱动（非界面演示动画） ──
  const pulse = useRef(0)
  useEffect(() => {
    let raf = 0
    const tick = () => {
      // 频谱能量是瞬时值，直接写入会让光影抖动；做低通平滑后再写 CSS 变量
      pulse.current += (readEnergy() - pulse.current) * 0.18
      document.documentElement.style.setProperty('--guaq-pulse', pulse.current.toFixed(3))
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [])

  const total = duration || currentSong?.duration || 0

  // ── 快捷键：输入框聚焦时全部让位，避免打字触发切歌 ──
  // 播放中 currentTime 每 250ms 变化，若把值塞进 deps，keydown 监听会频繁卸载重挂；
  // 用 ref 持有最新值，effect 只在稳定函数变化时挂载一次。
  const hotRef = useRef({ total, currentTime, volume, currentSong })
  // 每次渲染后把最新值写入 ref，供下方稳定的全局 keydown 监听读取（ref 不能在渲染期写入）
  useEffect(() => {
    hotRef.current = { total, currentTime, volume, currentSong }
  })
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // 组合键（Ctrl/Cmd/Alt）一律让位，避免覆盖系统/媒体快捷键
      if (e.ctrlKey || e.metaKey || e.altKey) return
      const el = e.target as HTMLElement | null
      // 输入框和进度/音量滑杆（role=slider，自身用方向键微调）聚焦时全局快捷键让位，
      // 否则在音量滑杆上按 ←/→ 会同时误触发进度条 seek ±5 秒
      if (
        el &&
        (el.tagName === 'INPUT' ||
          el.tagName === 'TEXTAREA' ||
          el.isContentEditable ||
          el.getAttribute('role') === 'slider')
      )
        return
      const { total, currentTime, volume, currentSong } = hotRef.current
      switch (e.key) {
        case ' ':
        case 'Spacebar':
          e.preventDefault()
          toggle()
          break
        case 'ArrowRight':
          e.preventDefault()
          seek(Math.min(total, currentTime + 5))
          break
        case 'ArrowLeft':
          e.preventDefault()
          seek(Math.max(0, currentTime - 5))
          break
        case 'n':
        case 'N':
          next()
          break
        case 'p':
        case 'P':
          prev()
          break
        case 'f':
        case 'F':
          if (currentSong) toggleFavorite(currentSong)
          break
        case 'm':
        case 'M':
          setVolume(volume === 0 ? 0.8 : 0)
          break
        case 'l':
        case 'L':
          window.guaq?.lyricToggle()
          break
        default:
          return
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [toggle, next, prev, seek, setVolume, toggleFavorite])

  // ── Media Session：把封面/歌名/上一曲/下一曲交给系统媒体控制 ──
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return
    const guaq = typeof window !== 'undefined' ? window.guaq : undefined
    let alive = true

    const setMetadata = (art: string) => {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: currentSong?.name ?? 'GUAQ',
        artist: currentSong?.artists ?? '',
        album: 'GUAQ',
        artwork: art ? [{ src: art, sizes: '512x512', type: 'image/jpeg' }] : undefined,
      })
    }

    const raw = currentSong?.cover ?? ''
    if (!raw) {
      setMetadata('')
    } else if (guaq?.isDesktop) {
      // 桌面端封面走 guaq-media://proxy 自定义协议，但系统媒体控制（Media Session）
      // 的 artwork 只接受 http/https/data/blob，不认自定义协议，导致浮窗没封面。
      // 这里经主进程拉取二进制转成 data URL（体积约几百 KB，仅单帧一次，可接受）。
      setMetadata('')
      guaq
        .fetchMedia(raw)
        .then((p: { ok: boolean; mime: string; body: number[] }) => {
          if (!alive || !p.ok || p.body.length === 0) return
          const bytes = new Uint8Array(p.body)
          let bin = ''
          for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
          setMetadata(`data:${p.mime || 'image/jpeg'};base64,${btoa(bin)}`)
        })
        .catch(() => {
          /* 取封面失败则保持无封面，不阻塞媒体控制 */
        })
    } else {
      // Web 预览：原 URL 本身就是 http(s)，可直接用
      setMetadata(raw)
    }

    navigator.mediaSession.playbackState = playing ? 'playing' : 'paused'
    return () => {
      alive = false
    }
  }, [currentSong, playing])

  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return
    const ms = navigator.mediaSession
    ms.setActionHandler('play', () => play())
    ms.setActionHandler('pause', () => pause())
    ms.setActionHandler('previoustrack', () => prev())
    ms.setActionHandler('nexttrack', () => next())
  }, [play, pause, prev, next])

  // ── 桌面歌词：算好「上一/当前/下一」句，只在当前句变化时推给浮窗 ──
  const lyricSent = useRef('')
  useEffect(() => {
    if (!window.guaq?.isDesktop) return
    // 只在当前句文本真正变化时发送，避免节流循环刷 IPC
    let cur: string
    if (currentSong && lyrics.length > 0) {
      let idx = -1
      for (let i = 0; i < lyrics.length; i++) {
        if (lyrics[i].time <= currentTime) idx = i
        else break
      }
      cur = idx >= 0 ? lyrics[idx].text : ''
      const payload: GuaqLyricPayload = {
        prev: idx > 0 ? lyrics[idx - 1].text : '',
        line: cur,
        next: idx >= 0 && idx < lyrics.length - 1 ? lyrics[idx + 1].text : '',
        playing,
      }
      if (cur !== lyricSent.current) {
        lyricSent.current = cur
        window.guaq!.lyricSet(payload)
      }
    } else if (currentSong) {
      // 有歌在放但暂时没有歌词，清空浮窗当前句
      if (lyricSent.current !== '') {
        lyricSent.current = ''
        window.guaq!.lyricSet({ line: '', prev: '', next: '', playing })
      }
    } else {
      // 无歌：复位浮窗为占位提示
      if (lyricSent.current !== '') {
        lyricSent.current = ''
        window.guaq!.lyricSet({ line: '', prev: '', next: '', playing: false })
      }
    }
  }, [lyrics, currentTime, currentSong, playing])

  return (
    <div className="app">
      <GuaqBackground />
      <TitleBar view={view} onView={setView} />
      <main className="app-main">
        {view === 'now' && <NowPlaying />}
        {view === 'search' && <SearchPage />}
        {view === 'rank' && <RankingPage />}
        {view === 'queue' && <Sidebar />}
        {view === 'likes' && <LikesPage />}
        {view === 'stats' && <StatsPage />}
      </main>
    </div>
  )
}
