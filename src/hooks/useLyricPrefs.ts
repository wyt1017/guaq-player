import { useEffect, useState } from 'react'

// 桌面歌词样式偏好（重构 P3 步骤 1 从 NowPlaying 迁出，纯搬移）。
// 落 localStorage 持久化，并在首次挂载与每次修改后同步给主进程浮窗。
const LYRIC_PREFS_KEY = 'guaq.lyricPrefs'

function defaultLyricPrefs(): GuaqLyricPrefs {
  return {
    mode: 'double',
    fontSize: 22,
    cur: '#ffffff',
    dim: '#aab2bd',
    locked: true,
  }
}

function loadLyricPrefs(): GuaqLyricPrefs {
  try {
    const raw = localStorage.getItem(LYRIC_PREFS_KEY)
    if (raw) return { ...defaultLyricPrefs(), ...JSON.parse(raw) }
  } catch {
    /* 解析失败用默认 */
  }
  return defaultLyricPrefs()
}

/** 桌面歌词偏好：读取本地持久化初值，apply 时同步写 localStorage 与主进程浮窗。 */
export function useLyricPrefs() {
  const [lyricPrefs, setLyricPrefs] = useState<GuaqLyricPrefs>(loadLyricPrefs)

  // 首渲染时把当前（含本地持久化）偏好同步给主进程，保证首次/重启拖进浮窗
  useEffect(() => {
    window.guaq?.lyricSetPrefs(lyricPrefs)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const applyLyricPrefs = (patch: Partial<GuaqLyricPrefs>) => {
    setLyricPrefs((prev) => {
      const next = { ...prev, ...patch }
      window.guaq?.lyricSetPrefs(next)
      try {
        window.localStorage.setItem(LYRIC_PREFS_KEY, JSON.stringify(next))
      } catch {
        /* 忽略写入失败 */
      }
      return next
    })
  }

  return { lyricPrefs, applyLyricPrefs }
}
