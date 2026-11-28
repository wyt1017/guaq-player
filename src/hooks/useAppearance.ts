import { useCallback, useEffect, useState } from 'react'
import { WEB_BG_PRESETS, webBgValue, webBgPreset } from '../lib/bgPresets'
import { scopedKey } from '../lib/accountScope'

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
/** 背景模式：blob=三团漂移光影；cover=封面模糊铺底；wave=频谱波形；custom=自选图片 */
export type BgMode = 'blob' | 'cover' | 'wave' | 'custom'

interface Appearance {
  lyricTheme: LyricTheme
  bgMode: BgMode
  /**
   * custom 模式的背景素材标识：
   *   · 桌面端 —— userData/backgrounds 内的纯文件名（bg-xxx.mp4）
   *   · Web 端  —— 内置预设 `web:<id>`（无法导入本地文件）
   * 空 = 未设置，渲染层回落 blob。
   */
  customBg: string
  /** 背景玻璃程度乘数（只作用于背景素材层+遮罩，不碰 UI 面板）：0=清晰，1=默认，2=重度磨砂 */
  bgGlass: number
}

const LYRIC_THEMES: LyricTheme[] = ['glass', 'focus', 'flow']
const BG_MODES: BgMode[] = ['blob', 'cover', 'wave', 'custom']

/** 背景素材文件名白名单：与主进程 bgFilenameAllowed 同规则
    （图片 jpg/jpeg/png/webp，视频 mp4/webm）。
    这里只做「历史脏数据不炸 UI」的兜底校验，真正的安全边界在主进程。 */
const BG_FILE_RE = /^[a-z0-9_-]+\.(jpg|jpeg|png|webp|mp4|webm)$/i

/** customBg 合法性：Web 内置素材（web:<id>）或桌面端文件名 */
function bgValueValid(v: string): boolean {
  return v.startsWith('web:') ? webBgPreset(v) !== null : BG_FILE_RE.test(v)
}

function defaults(): Appearance {
  return { lyricTheme: 'glass', bgMode: 'blob', customBg: '', bgGlass: 1 }
}

function load(): Appearance {
  const d = defaults()
  try {
    const raw = localStorage.getItem(scopedKey(APPEARANCE_KEY))
    if (!raw) return d
    const o = JSON.parse(raw) as Partial<Appearance>
    // 逐字段校验：localStorage 里可能是旧版本/手改过的值，
    // 非法值会让 data 属性匹配不到任何 CSS 规则 → 主题静默失效成「无样式」
    return {
      lyricTheme: LYRIC_THEMES.includes(o.lyricTheme as LyricTheme)
        ? (o.lyricTheme as LyricTheme)
        : d.lyricTheme,
      bgMode: BG_MODES.includes(o.bgMode as BgMode) ? (o.bgMode as BgMode) : d.bgMode,
      // 标识不合法（旧版本/手改）一律清空，渲染层会回落到 blob
      customBg:
        typeof o.customBg === 'string' && bgValueValid(o.customBg) ? o.customBg : d.customBg,
      // 背景玻璃：非法/越界一律回默认（兼容清理旧 glassAlpha 字段，直接忽略）
      bgGlass:
        typeof o.bgGlass === 'number' && Number.isFinite(o.bgGlass)
          ? Math.min(2, Math.max(0, o.bgGlass))
          : d.bgGlass,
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
  // 背景玻璃程度走内联 CSS 变量（数值连续，不适合 data 属性 + 选择器枚举）
  el.style.setProperty('--bg-glass', String(a.bgGlass))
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
      let next = { ...prev, bgMode }
      // Web 端没有主进程、不能导入素材：首次切到「自定义」时自动选第一个内置
      // 视频。否则空选择会回落光影，用户点了「自定义」却看不出任何变化，
      // 会以为按钮坏了（桌面端空选择则保留「去图库里挑」的引导态）。
      const isDesktop = typeof window !== 'undefined' && !!window.guaq
      if (bgMode === 'custom' && !prev.customBg && !isDesktop) {
        next = { ...next, customBg: webBgValue(WEB_BG_PRESETS[0].id) }
      }
      applyToDom(next)
      persist(next)
      return next
    })
  }, [])

  /** 设置/清空自定义背景图文件名（清空 = 恢复默认） */
  const setCustomBg = useCallback((customBg: string) => {
    setAppearance((prev) => {
      const next = { ...prev, customBg }
      persist(next)
      return next
    })
  }, [])

  /** 调背景玻璃程度（0~2，拖动滑杆实时生效，写 <html> 内联变量 --bg-glass） */
  const setBgGlass = useCallback((bgGlass: number) => {
    const v = Math.min(2, Math.max(0, bgGlass))
    setAppearance((prev) => {
      const next = { ...prev, bgGlass: v }
      applyToDom(next)
      persist(next)
      return next
    })
  }, [])

  return { appearance, setLyricTheme, setBgMode, setCustomBg, setBgGlass }
}

function persist(a: Appearance): void {
  try {
    localStorage.setItem(scopedKey(APPEARANCE_KEY), JSON.stringify(a))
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
  { key: 'custom', label: '自定义', hint: '自选素材铺底' },
]
