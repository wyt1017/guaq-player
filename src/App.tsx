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

const LS_VIEW = 'guaq.view'

function loadView(): View {
  try {
    const v = localStorage.getItem(LS_VIEW)
    if (v === 'now' || v === 'search' || v === 'rank' || v === 'queue' || v === 'likes') return v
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
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null
      // 输入框和进度/音量滑杆（role=slider，自身用方向键微调）聚焦时全局快捷键让位，
      // 否则在音量滑杆上按 ←/→ 会同时误触发进度条 seek ±5 秒
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable || el.getAttribute('role') === 'slider')) return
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
        default:
          return
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [toggle, next, prev, seek, setVolume, toggleFavorite, currentSong, currentTime, volume, total])

  // ── Media Session：把歌名/封面/上一曲/下一曲交给系统媒体控制 ──
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return
    const art = currentSong?.cover ? coverUrl(currentSong.cover) : ''
    navigator.mediaSession.metadata = new MediaMetadata({
      title: currentSong?.name ?? 'GUAQ',
      artist: currentSong?.artists ?? '',
      album: 'GUAQ',
      artwork: art ? [{ src: art, sizes: '512x512', type: 'image/jpeg' }] : undefined,
    })
    navigator.mediaSession.playbackState = playing ? 'playing' : 'paused'
  }, [currentSong, playing])

  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return
    const ms = navigator.mediaSession
    ms.setActionHandler('play', () => play())
    ms.setActionHandler('pause', () => pause())
    ms.setActionHandler('previoustrack', () => prev())
    ms.setActionHandler('nexttrack', () => next())
  }, [play, pause, prev, next])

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
      </main>
    </div>
  )
}