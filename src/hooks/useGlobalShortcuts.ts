import { useEffect, useRef } from 'react'
import { getPosition } from './usePlayer'
import type { Song } from './usePlayer'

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
  /** 进入 / 退出粒子空间（P 键） */
  onToggleParticle: () => void
}

/**
 * 全局快捷键（重构 P3 步骤 5 从 App 迁出，纯搬移）：
 * 空格播放/暂停、←→ 快进退 10 秒、Ctrl+←/→ 切歌、↑↓ 音量、F 收藏、M 静音、
 * L 桌面歌词。输入框与滑杆（role=slider，自身用方向键微调）聚焦时全部让位，
 * Alt 组合键一律让位。
 *
 * 切歌从裸字母 N/P 改到 Ctrl+←/→：裸字母最容易在别处打字时误触。
 * 除方向键外一律要求非组合键，避免把 Ctrl+F（查找）之类系统快捷键吃掉。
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
}: Options) {
  const hotRef = useRef({ total, volume, currentSong })
  // 每次渲染后把最新值写入 ref，供下方稳定的全局 keydown 监听读取（ref 不能在渲染期写入）
  useEffect(() => {
    hotRef.current = { total, volume, currentSong }
  })

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.altKey) return
      // e.target 未必是元素：事件被派发到 window/document（焦点不在任何元素上、
      // 或由扩展/IME 合成派发）时它是 window，没有 getAttribute —— 直接调用会抛
      // TypeError，整个快捷键处理链随之中断。故先收窄到 HTMLElement。
      const t = e.target
      const el = t instanceof HTMLElement ? t : null
      // 输入框和进度/音量滑杆（role=slider，自身用方向键微调）聚焦时全局快捷键让位，
      // 否则在音量滑杆上按 ←/→ 会同时误触发进度条 seek。
      // BUTTON 一并让位：按钮聚焦后按空格/回车会「激活」它，若全局快捷键同时抢空格，
      // 会出现「点过一次播放键后，再按空格既切歌又触发按钮」的双触发。
      // BUTTON 让位是为了避免空格/回车双触发（按钮聚焦后按空格会「激活」它）。
      // 但字母键不会激活按钮，所以 P 要放行 —— 否则用户点过播放键、焦点还在按钮上时
      // 按 P 会失效。这是唯一对 BUTTON 例外的键。
      const isLetterP = e.key === 'p' || e.key === 'P'
      if (
        el &&
        (el.tagName === 'INPUT' ||
          el.tagName === 'TEXTAREA' ||
          (el.tagName === 'BUTTON' && !isLetterP) ||
          el.isContentEditable ||
          el.getAttribute('role') === 'slider')
      )
        return
      const { total, volume, currentSong } = hotRef.current
      // 进度不取 ref（会是过期值），命令式读最新值
      const pos = getPosition()
      // 只有切歌一项走组合键，其余键位在组合键下全部让位
      const combo = e.ctrlKey || e.metaKey
      switch (e.key) {
        case ' ':
        case 'Spacebar':
          if (combo) return
          e.preventDefault()
          toggle()
          break
        case 'ArrowRight':
          e.preventDefault()
          if (combo) next()
          else seek(Math.min(total, pos + SEEK_STEP))
          break
        case 'ArrowLeft':
          e.preventDefault()
          if (combo) prev()
          else seek(Math.max(0, pos - SEEK_STEP))
          break
        case 'ArrowUp':
          if (combo) return
          e.preventDefault()
          setVolume(Math.min(1, volume + VOLUME_STEP))
          break
        case 'ArrowDown':
          if (combo) return
          e.preventDefault()
          setVolume(Math.max(0, volume - VOLUME_STEP))
          break
        case 'f':
        case 'F':
          if (combo) return
          if (currentSong) toggleFavorite(currentSong)
          break
        case 'm':
        case 'M':
          if (combo) return
          setVolume(volume === 0 ? 0.8 : 0)
          break
        case 'l':
        case 'L':
          if (combo) return
          window.guaq?.lyricToggle()
          break
        case 'p':
        case 'P':
          if (combo) return
          onToggleParticle()
          break
        default:
          return
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [toggle, next, prev, seek, setVolume, toggleFavorite, onToggleParticle])
}
