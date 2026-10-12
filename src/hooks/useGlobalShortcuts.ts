import { useEffect, useRef } from 'react'
import { getPosition } from './usePlayer'
import type { Song } from './usePlayer'

interface Options {
  total: number
  volume: number
  currentSong: Song | null
  toggle: () => void
  next: () => void
  prev: () => void
  seek: (t: number) => void
  setVolume: (v: number) => void
  toggleFavorite: (s: Song) => void
}

/**
 * 全局快捷键（重构 P3 步骤 5 从 App 迁出，纯搬移）：
 * 空格播放/暂停、←→ 快进退、N/P 切歌、F 收藏、M 静音、L 桌面歌词。
 * 输入框与滑杆（role=slider，自身用方向键微调）聚焦时全部让位，组合键一律让位。
 *
 * 播放进度不放进 ref/deps：事件触发时用 getPosition() 命令式读取最新值，
 * keydown 监听只在稳定函数变化时挂载一次，App 本身不订阅 250ms 高频进度。
 */
export function useGlobalShortcuts({
  total,
  volume,
  currentSong,
  toggle,
  next,
  prev,
  seek,
  setVolume,
  toggleFavorite,
}: Options) {
  const hotRef = useRef({ total, volume, currentSong })
  // 每次渲染后把最新值写入 ref，供下方稳定的全局 keydown 监听读取（ref 不能在渲染期写入）
  useEffect(() => {
    hotRef.current = { total, volume, currentSong }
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
      const { total, volume, currentSong } = hotRef.current
      // 进度不取 ref（会是过期值），命令式读最新值
      const pos = getPosition()
      switch (e.key) {
        case ' ':
        case 'Spacebar':
          e.preventDefault()
          toggle()
          break
        case 'ArrowRight':
          e.preventDefault()
          seek(Math.min(total, pos + 5))
          break
        case 'ArrowLeft':
          e.preventDefault()
          seek(Math.max(0, pos - 5))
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
}
