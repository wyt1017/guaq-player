import { useEffect, useRef } from 'react'
import { getPosition } from './usePlayer'
import type { Song } from './usePlayer'
import { isEditableTarget, matchShortcut } from '../lib/shortcuts'

/** ←/→ 每次快进退的秒数 */
const SEEK_STEP = 10
/** ↑/↓ 每次增减的音量比例 */
const VOLUME_STEP = 0.05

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
  /** 进入 / 退出粒子空间（Ctrl+Alt+G） */
  onToggleParticle: () => void
  /** 打开 / 关闭设置（Ctrl+,） */
  onToggleSettings: () => void
  /** 门禁态（未登录且强制登录）时不响应，避免登录后莫名落在设置页 */
  enabled?: boolean
}

/**
 * 全局快捷键：所有功能动作都是组合键，单键只留 Esc（由各浮层自己处理）。
 *
 * 键位表在 `src/lib/shortcuts.ts`，本 hook 只负责把 id 映射到动作：
 * Ctrl+Alt+P 播放/暂停、Ctrl+Shift+←/→ 快进退 10 秒、
 * Ctrl+Alt+PageUp/PageDown 上/下一曲、Ctrl+Shift+↑/↓ 音量、
 * Ctrl+Alt+F 收藏、Ctrl+Alt+M 静音、Ctrl+Alt+G 粒子空间、Ctrl+, 设置。
 *
 * 为什么不再有裸字母：输入框虽然已经让位，但焦点在页面空白或按钮上时，
 * 一个 F 就会悄悄改收藏、一个 M 会让用户静音后不知道按什么恢复。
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
  onToggleParticle,
  onToggleSettings,
  enabled = true,
}: Options) {
  const hotRef = useRef({ total, volume, currentSong })
  // 每次渲染后把最新值写入 ref，供下方稳定的全局 keydown 监听读取（ref 不能在渲染期写入）
  useEffect(() => {
    hotRef.current = { total, volume, currentSong }
  })

  useEffect(() => {
    if (!enabled) return
    const onKey = (e: KeyboardEvent) => {
      const el = e.target instanceof HTMLElement ? e.target : null
      // 输入框、文本域、可编辑区、滑杆聚焦时让位：
      // 滑杆自己用方向键微调，不能同时触发全局 seek / 音量。
      if (isEditableTarget(el)) return
      const action = matchShortcut(e)
      if (!action) return
      // 未命中的组合键（比如 Ctrl+Alt+Q）不动，避免吃掉系统/浏览器快捷键
      e.preventDefault()
      // 连按保护：开关类动作按住不重复触发；音量/快进允许长按微调。
      if (
        e.repeat &&
        (action === 'play' ||
          action === 'next' ||
          action === 'prev' ||
          action === 'favorite' ||
          action === 'mute' ||
          action === 'particle' ||
          action === 'settings')
      )
        return

      const { total, volume, currentSong } = hotRef.current
      // 进度不取 ref（会是过期值），命令式读最新值
      const pos = getPosition()
      switch (action) {
        case 'play':
          toggle()
          break
        case 'seekBack':
          seek(Math.max(0, pos - SEEK_STEP))
          break
        case 'seekForward':
          seek(Math.min(total, pos + SEEK_STEP))
          break
        case 'prev':
          prev()
          break
        case 'next':
          next()
          break
        case 'volumeUp':
          setVolume(Math.min(1, volume + VOLUME_STEP))
          break
        case 'volumeDown':
          setVolume(Math.max(0, volume - VOLUME_STEP))
          break
        case 'favorite':
          if (currentSong) toggleFavorite(currentSong)
          break
        case 'mute':
          setVolume(volume === 0 ? 0.8 : 0)
          break
        case 'particle':
          onToggleParticle()
          break
        case 'settings':
          onToggleSettings()
          break
        default:
          break
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [
    enabled,
    toggle,
    next,
    prev,
    seek,
    setVolume,
    toggleFavorite,
    onToggleParticle,
    onToggleSettings,
  ])
}
