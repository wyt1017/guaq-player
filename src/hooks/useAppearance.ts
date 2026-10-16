import { useCallback, useEffect, useState } from 'react'

/**
 * 外观偏好：歌词主题 + 背景模式。
 *
 * 与 useLyricPrefs 分开的理由：那份偏好是**桌面歌词浮窗**的样式（字号/配色/锁定），
 * 要经 IPC 下发给独立窗口；这里是**主窗口内**的观感（歌词主题、背景模式），
 * 浮窗完全不关心，混在一起会让每次改主题都白发一轮 IPC。
 *
 * 落地方式：状态持久化到 localStorage，同时把结果写到 <html> 的 data 属性上，
 * 由 CSS 按属性选择器切换整套变量/规则。**不为每套主题写一个组件**——
 * 这样新增主题只是加一段 CSS，不碰任何 TSX。
 */
const APPEARANCE_KEY = 'guaq.appearance'

/** 歌词主题：玻璃=通透列表；聚焦=当前行放大居中、上下景深虚化；流光=渐变扫光 */
export type LyricTheme = 'glass' | 'focus' | 'flow'
/** 背景模式：blob=三团漂移光影；cover=封面模糊铺底；wave=频谱波形 */
export type BgMode = 'blob' | 'cover' | 'wave'

interface Appearance {
  lyricTheme: LyricTheme
  bgMode: BgMode
}

const LYRIC_THEMES: LyricTheme[] = ['glass', 'focus', 'flow']
const BG_MODES: BgMode[] = ['blob', 'cover', 'wave']

function defaults(): Appearance {
  return { lyricTheme: 'glass', bgMode: 'blob' }
}

function load(): Appearance {
  const d = defaults()
  try {
    const raw = localStorage.getItem(APPEARANCE_KEY)
    if (!raw) return d
    const o = JSON.parse(raw) as Partial<Appearance>
    // 逐字段校验：localStorage 里可能是旧版本/手改过的值，
    // 非法值会让 data 属性匹配不到任何 CSS 规则 → 主题静默失效成「无样式」
    return {
      lyricTheme: LYRIC_THEMES.includes(o.lyricTheme as LyricTheme)
        ? (o.lyricTheme as LyricTheme)
        : d.lyricTheme,
      bgMode: BG_MODES.includes(o.bgMode as BgMode) ? (o.bgMode as BgMode) : d.bgMode,
    }
  } catch {
    return d
  }
}

/** 把偏好写到 <html> 上供 CSS 消费 */
function applyToDom(a: Appearance): void {
  const el = document.documentElement
  el.dataset.lyricTheme = a.lyricTheme
  el.dataset.bgMode = a.bgMode
}

/**
 * 外观偏好。返回当前值与 setter；改动即时落 DOM + localStorage。
 * 首次渲染前就写好 data 属性（在 useState 初始化里做），避免先按默认主题
 * 渲染一帧、再跳到用户主题的闪烁。
 */
export function useAppearance() {
  const [appearance, setAppearance] = useState<Appearance>(() => {
    const a = load()
    applyToDom(a)
    return a
  })

  // 兜底：某些环境下首次初始化可能早于 documentElement 可用（理论上不会，
  // 但 SSR/测试环境会），这里再同步一次，成本可忽略
  useEffect(() => {
    applyToDom(appearance)
  }, [appearance])

  const setLyricTheme = useCallback((lyricTheme: LyricTheme) => {
    setAppearance((prev) => {
      const next = { ...prev, lyricTheme }
      applyToDom(next)
      persist(next)
      return next
    })
  }, [])

  const setBgMode = useCallback((bgMode: BgMode) => {
    setAppearance((prev) => {
      const next = { ...prev, bgMode }
      applyToDom(next)
      persist(next)
      return next
    })
  }, [])

  return { appearance, setLyricTheme, setBgMode }
}

function persist(a: Appearance): void {
  try {
    localStorage.setItem(APPEARANCE_KEY, JSON.stringify(a))
  } catch {
    /* 存储不可用时仅保留内存态 */
  }
}

export const LYRIC_THEME_META: { key: LyricTheme; label: string; hint: string }[] = [
  { key: 'glass', label: '玻璃', hint: '通透列表，默认' },
  { key: 'focus', label: '聚焦', hint: '当前行放大居中' },
  { key: 'flow', label: '流光', hint: '渐变扫光' },
]

export const BG_MODE_META: { key: BgMode; label: string; hint: string }[] = [
  { key: 'blob', label: '光影', hint: '随歌漂移' },
  { key: 'cover', label: '封面', hint: '模糊铺底' },
  { key: 'wave', label: '波形', hint: '频谱律动' },
]
