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

// ── 按歌曲的歌词校准（per-song offset）──────────────────────────────────
//
// 为什么需要它：原先只有一个全局 `prefs.offset`，用户为 A 歌（翻唱版整体慢 2s）
// 校准 +2s 之后，**所有其他歌都被一起带偏 2s**，而它们原本是准的。校准一首等于
// 毁掉全部，用户会认为这个功能是坏的。
//
// 取值口径：`getLyricOffset(key)` 先查本曲偏移，没有才回退全局 `prefs.offset`。
// 回退而不是直接废掉全局值，是为了**不破坏旧存档**——老用户已经调过的偏移继续生效，
// 新校准一律落到本曲。
//
// 为什么单独一张表而不塞进 prefs：prefs 会被 `lyricSetPrefs` 整包同步给主进程浮窗
// （electron/lyricWindow.ts），而 per-song 表可能有上百条、且只在渲染层生效
// （浮窗的歌词文本由 DesktopLyricBridge 算好再推），塞进去只会让 IPC 白搬数据。
const LYRIC_OFFSETS_KEY = 'guaq.lyricOffsets'

function loadOffsets(): Record<string, number> {
  try {
    const raw = localStorage.getItem(scopedKey(LYRIC_OFFSETS_KEY))
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    // 元素级校验：存档可能被手改/来自未来版本，非有限数一律丢弃
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Record<string, number> = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isFinite(v)) out[k] = v
    }
    return out
  } catch {
    return {}
  }
}

let offsets: Record<string, number> = loadOffsets()

function saveOffsets(): void {
  try {
    window.localStorage.setItem(scopedKey(LYRIC_OFFSETS_KEY), JSON.stringify(offsets))
  } catch {
    /* 隐私模式等仅保留内存态 */
  }
}

/** 该歌生效的校准偏移（秒）：本曲有校准取本曲，否则回退全局值。key 为空返回全局值。 */
export function getLyricOffset(key: string): number {
  return key && key in offsets ? offsets[key] : prefs.offset
}

/** 该歌是否单独校准过（UI 用：区分「本曲校准」与「沿用全局默认」） */
export function hasLyricOffset(key: string): boolean {
  return !!key && key in offsets
}

/** 写入本曲校准偏移（秒）。key 为空或值非有限数时静默忽略，避免脏数据入库。 */
export function setLyricOffset(key: string, v: number): void {
  if (!key || !Number.isFinite(v)) return
  if (offsets[key] === v) return
  offsets = { ...offsets, [key]: v }
  saveOffsets()
  // 必须广播：页内歌词 / 桌面浮窗 / 粒子空间三个消费点都靠它重算高亮行
  emit()
}

/** 清除本曲校准，回到全局默认 */
export function clearLyricOffset(key: string): void {
  if (!key || !(key in offsets)) return
  const next = { ...offsets }
  delete next[key]
  offsets = next
  saveOffsets()
  emit()
}

/**
 * 订阅某首歌的生效偏移。
 *
 * 为什么不能复用 `useLyricPrefs()`：它的 getSnapshot 返回 `prefs` 对象引用，
 * per-song 表变化时该引用不变，React 会认为状态没变而跳过重渲染——三个消费点
 * 就会停在旧偏移上。这里 getSnapshot 返回 number，值一变即触发重渲染。
 */
export function useLyricOffset(key: string): number {
  return useSyncExternalStore(subscribe, () => getLyricOffset(key))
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
