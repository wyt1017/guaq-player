import { useSyncExternalStore } from 'react'
import { scopedKey } from '../lib/accountScope'

// 歌词偏好（重构 P3 步骤 1 从 NowPlaying 迁出；本版改为模块级 store）。
//
// 为什么不能用 useState 实现：本 hook 有**两个消费点**——NowPlaying（设置入口）
// 与 DesktopLyricBridge（推送桌面浮窗）。useState 每次调用都持有一份独立状态，
// 于是用户在设置里改「歌词校准」后，只有 NowPlaying 那份更新：
// 应用内歌词立刻跟随，而浮窗的 offset 永远停在启动时读到的值，且只有重启才同步。
// 改为模块级 store + useSyncExternalStore 后，两个消费点共享同一份状态，改一处两处都变。
const LYRIC_PREFS_KEY = 'guaq.lyricPrefs'

function defaultLyricPrefs(): GuaqLyricPrefs {
  return {
    mode: 'double',
    fontSize: 22,
    cur: '#ffffff',
    dim: '#aab2bd',
    locked: true,
    offset: 0,
    showTrans: true,
  }
}

function loadLyricPrefs(): GuaqLyricPrefs {
  const d = defaultLyricPrefs()
  try {
    const raw = localStorage.getItem(scopedKey(LYRIC_PREFS_KEY))
    if (!raw) return d
    const parsed: unknown = JSON.parse(raw)
    // 元素级校验：localStorage 可能被手改、旧版本写入异构结构，或存档来自未来版本。
    // 若整体 spread 合并，一个 `fontSize: "big"` 之类的脏值会一路透传到浮窗 CSS 变量
    // 与主进程窗口尺寸计算，产生 NaN 尺寸或非法样式。故逐字段「类型不符则退回默认」。
    if (!parsed || typeof parsed !== 'object') return d
    const o = parsed as Record<string, unknown>
    return {
      mode: o.mode === 'single' || o.mode === 'double' ? o.mode : d.mode,
      fontSize:
        typeof o.fontSize === 'number' && Number.isFinite(o.fontSize) ? o.fontSize : d.fontSize,
      cur: typeof o.cur === 'string' ? o.cur : d.cur,
      dim: typeof o.dim === 'string' ? o.dim : d.dim,
      locked: typeof o.locked === 'boolean' ? o.locked : d.locked,
      offset: typeof o.offset === 'number' && Number.isFinite(o.offset) ? o.offset : d.offset,
      showTrans: typeof o.showTrans === 'boolean' ? o.showTrans : d.showTrans,
    }
  } catch {
    /* 解析失败用默认 */
  }
  return d
}

// ── 模块级状态 ──
let prefs: GuaqLyricPrefs = loadLyricPrefs()
const listeners = new Set<() => void>()

function emit(): void {
  listeners.forEach((l) => l())
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** 首次挂载时把当前偏好同步给主进程浮窗，保证重启后拖进浮窗即生效 */
let syncedToHost = false
function syncToHostOnce(): void {
  if (syncedToHost) return
  syncedToHost = true
  window.guaq?.lyricSetPrefs(prefs)
}

/** 歌词偏好（模块级共享）：任何消费点的修改都会广播给其余消费点。 */
export function useLyricPrefs() {
  const lyricPrefs = useSyncExternalStore(subscribe, () => prefs)

  // 首个消费点挂载时同步一次给主进程。放在渲染期之外（store 层已保证幂等）
  if (!syncedToHost) syncToHostOnce()

  const applyLyricPrefs = (patch: Partial<GuaqLyricPrefs>) => {
    prefs = { ...prefs, ...patch }
    window.guaq?.lyricSetPrefs(prefs)
    try {
      window.localStorage.setItem(scopedKey(LYRIC_PREFS_KEY), JSON.stringify(prefs))
    } catch {
      /* 忽略写入失败 */
    }
    emit()
  }

  return { lyricPrefs, applyLyricPrefs }
}

/**
 * 恢复默认歌词样式。
 *
 * 与 applyLyricPrefs 走同一条落地路径：模块级状态、主进程浮窗、localStorage
 * 三处一起更新。设置页的「恢复默认」直接调用它，不自己拼一份默认值——
 * 默认值只允许有一个来源。
 */
export function resetLyricPrefs(): void {
  prefs = defaultLyricPrefs()
  window.guaq?.lyricSetPrefs(prefs)
  try {
    window.localStorage.setItem(scopedKey(LYRIC_PREFS_KEY), JSON.stringify(prefs))
  } catch {
    /* 忽略写入失败 */
  }
  emit()
}
