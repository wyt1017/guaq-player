// localStorage 持久化封装（重构 P1 步骤 2）。
//
// 从 usePlayer.ts 抽出：4 个 LS key、读取（含 JSON 解析与结构校验）、写入（含 try/catch）。
// 上层（store 壳 / library / queueStore）只关心「存什么」，不再重复写
// localStorage + try/catch 的样板；隐私模式（localStorage 抛错）统一在此吞掉并回退默认值。
import type { Playlist, PlayMode, Song } from './types'
import { scopedKey } from '../../lib/accountScope'
import { writeWithQuotaFallback } from '../../lib/storageQuota'

const LS_QUEUE = 'guaq.queue'
const LS_VOLUME = 'guaq.volume'
const LS_FAVORITES = 'guaq.favorites'
const LS_PLAYLISTS = 'guaq.playlists'
const LS_MODE = 'guaq.mode'

/** 音量缺省值（无存档或存档非法时使用） */
const DEFAULT_VOLUME = 0.8

/** 写盘失败 → 内存暂存 → 30 秒自动重试；界面据 SaveIssue 展示顶部提示条 */
const PENDING_SESSION_PREFIX = 'guaq.save.unsaved:'
const RETRY_MS = 30_000

const KEY_LABELS: Record<string, string> = {
  [LS_QUEUE]: '播放队列',
  [LS_VOLUME]: '音量',
  [LS_FAVORITES]: '收藏',
  [LS_PLAYLISTS]: '歌单',
  [LS_MODE]: '播放模式',
}

export interface SaveIssue {
  /** 实际存储 key（可能带 @uid 作用域，仅供内部定位，界面只展示 label） */
  key: string
  label: string
  at: number
}

interface PendingSave {
  value: unknown
  at: number
}

const pending = new Map<string, PendingSave>()
const listeners = new Set<() => void>()
const EMPTY_ISSUES: SaveIssue[] = []
let issueSnapshot: SaveIssue[] = EMPTY_ISSUES
let retryTimer: ReturnType<typeof setTimeout> | null = null

function labelOf(storageKey: string): string {
  for (const [base, label] of Object.entries(KEY_LABELS)) {
    if (storageKey === base || storageKey.startsWith(`${base}@`)) return label
  }
  return '本地数据'
}

function refreshIssues(): void {
  issueSnapshot =
    pending.size === 0
      ? EMPTY_ISSUES
      : [...pending].map(([key, item]) => ({ key, label: labelOf(key), at: item.at }))
  // 订阅方异常不能打断保存流程
  for (const fn of listeners) {
    try {
      fn()
    } catch {
      /* ignore */
    }
  }
}

/** 订阅写盘失败状态（供全局提示条 useSyncExternalStore 使用） */
export function subscribeSaveIssues(fn: () => void): () => void {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}

/** 当前尚未落盘的资产列表（快照引用稳定，空态复用同一个数组） */
export function getSaveIssues(): SaveIssue[] {
  return issueSnapshot
}

function pendingSessionKey(storageKey: string): string {
  return PENDING_SESSION_PREFIX + storageKey
}

function writePendingSession(storageKey: string, value: unknown): void {
  try {
    if (typeof sessionStorage === 'undefined') return
    sessionStorage.setItem(pendingSessionKey(storageKey), JSON.stringify(value))
  } catch {
    /* 会话存储也不可用时至少保留内存副本 */
  }
}

function clearPendingSession(storageKey: string): void {
  try {
    if (typeof sessionStorage === 'undefined') return
    sessionStorage.removeItem(pendingSessionKey(storageKey))
  } catch {
    /* ignore */
  }
}

function readPendingSession(storageKey: string): string | null {
  try {
    if (typeof sessionStorage === 'undefined') return null
    return sessionStorage.getItem(pendingSessionKey(storageKey))
  } catch {
    return null
  }
}

function scheduleRetry(): void {
  if (retryTimer !== null || typeof window === 'undefined') return
  const t = setTimeout(() => {
    retryTimer = null
    flushPendingSaves()
  }, RETRY_MS)
  retryTimer = t
  // Node 自检环境：不让 30 秒重试定时器拖住进程退出（浏览器里没有 unref）
  ;(t as unknown as { unref?: () => void }).unref?.()
}

function rememberPending(storageKey: string, value: unknown): void {
  pending.set(storageKey, { value, at: Date.now() })
  writePendingSession(storageKey, value)
  scheduleRetry()
  refreshIssues()
}

/**
 * 立即重试所有待写盘存档（30 秒定时器、切后台/关窗事件、提示条「立即重试」共用）。
 *
 * @returns 是否全部写完（仍有失败会重新排下一次重试并保持提示）
 */
export function flushPendingSaves(): boolean {
  if (retryTimer !== null) {
    clearTimeout(retryTimer)
    retryTimer = null
  }
  let allOk = true
  for (const [storageKey, item] of [...pending]) {
    let body: string
    try {
      body = JSON.stringify(item.value)
    } catch (e) {
      allOk = false
      warnWriteFailure(storageKey, e)
      continue
    }
    if (writeWithQuotaFallback(storageKey, body)) {
      pending.delete(storageKey)
      saveWarned.delete(storageKey)
      clearPendingSession(storageKey)
    } else {
      allOk = false
    }
  }
  if (pending.size > 0) scheduleRetry()
  refreshIssues()
  return allOk
}

/**
 * 校验一个持久化元素是否是结构完整的 Song。
 *
 * 为什么必须做元素级校验：`loadList` 此前只保证「是 JSON、是数组」，元素本身
 * 可能是 null / 字符串 / 缺字段的对象（旧版本存档、外部篡改、写入被截断）。
 * 这类脏元素一旦进入队列/收藏，渲染层 `keyOf(song)` 会在 `song.id` 处抛
 * TypeError；由于 App 无 ErrorBoundary，整个界面直接白屏且无法自救。
 * 这里按「必须能被 keyOf/sameSong 安全消费」的最小契约校验，脏元素一律丢弃。
 */
function isSong(item: unknown): item is Song {
  const s = item as Partial<Song> | null
  return (
    !!s &&
    typeof s === 'object' &&
    (typeof s.id === 'number' || typeof s.id === 'string') &&
    typeof s.name === 'string' &&
    typeof s.artists === 'string'
  )
}

/** 损坏/含非法元素原始存档的兜底副本后缀（`guaq.favorites.corrupt` 等） */
const CORRUPT_SUFFIX = '.corrupt'

/**
 * 读取异常或过滤掉非法元素前，把原始字符串原样另存一份。
 *
 * 为什么需要：以前 `loadList` 解析失败直接返回 `[]`，下一次收藏/删队列就会把
 * 空数组（或只剩新加的一条）写回原 key，原始存档被**不可逆覆盖**。先留副本
 * 再继续工作，至少给人工恢复留一条后路；备份写失败不影响主流程。
 */
function backupCorrupt(storageKey: string, raw: string | null, reason: unknown): void {
  if (!raw) return
  const backupKey = storageKey + CORRUPT_SUFFIX
  if (writeWithQuotaFallback(backupKey, raw)) {
    console.warn(`[dbg] 本地存档 ${storageKey} 读取异常，已原样备份到 .corrupt：`, reason)
  } else {
    console.warn(
      `[dbg] 本地存档 ${storageKey} 读取异常，且配额不足无法写入 .corrupt 备份（原档仍在主 key）:`,
      reason,
    )
  }
}

/**
 * 读取一个数组存档；非 JSON / 非数组 / 隐私模式一律回退空数组。
 * 解析失败或有元素被过滤时先把原始内容备份，避免后续 save 覆盖掉可恢复的数据。
 * 若 sessionStorage 里有上次配额失败留下的最新副本，优先返回并尝试补写。
 */
function loadList<T>(key: string, isValid?: (item: unknown) => boolean): T[] {
  const storageKey = scopedKey(key)
  const pendingRaw = readPendingSession(storageKey)
  if (pendingRaw !== null) {
    try {
      const parsed: unknown = JSON.parse(pendingRaw)
      if (Array.isArray(parsed)) {
        const list = isValid ? parsed.filter(isValid) : parsed
        if (isValid && list.length !== parsed.length) {
          backupCorrupt(
            storageKey,
            pendingRaw,
            `会话待写存档过滤了 ${parsed.length - list.length} 个结构非法的元素`,
          )
        }
        // 会话副本是上次写盘失败前的最新值：先给界面用，并趁现在重试落盘
        writeScoped(storageKey, list)
        return list as T[]
      }
      backupCorrupt(storageKey, pendingRaw, '会话待写存档不是数组')
      clearPendingSession(storageKey)
    } catch (e) {
      backupCorrupt(storageKey, pendingRaw, e)
      clearPendingSession(storageKey)
    }
  }
  let raw: string | null = null
  try {
    // 账号分仓：同一台机器上 A 的收藏不会出现在 B 的账号里（见 lib/accountScope）
    raw = localStorage.getItem(storageKey)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) {
      backupCorrupt(storageKey, raw, '存档不是数组')
      return []
    }
    if (!isValid) return parsed as T[]
    const list = parsed.filter(isValid)
    if (list.length !== parsed.length) {
      backupCorrupt(storageKey, raw, `过滤了 ${parsed.length - list.length} 个结构非法的元素`)
    }
    return list as T[]
  } catch (e) {
    backupCorrupt(storageKey, raw, e)
    return []
  }
}

/** 写失败过的 key（只告警一次，避免每次收藏都刷屏；保存成功后复位） */
const saveWarned = new Set<string>()

function warnWriteFailure(storageKey: string, error?: unknown): void {
  if (saveWarned.has(storageKey)) return
  saveWarned.add(storageKey)
  console.warn(
    `[dbg] 本地存档 ${storageKey}（${labelOf(storageKey)}）写入失败（可能是配额已满），最新改动已暂存并将在 ${RETRY_MS / 1000} 秒内自动重试:`,
    error ?? '',
  )
}

/** 写入已带作用域的 storageKey；失败时暂存内存/会话存储并通知界面（旧值原样保留） */
function writeScoped(storageKey: string, value: unknown): boolean {
  let body: string
  try {
    body = JSON.stringify(value)
  } catch (e) {
    rememberPending(storageKey, value)
    warnWriteFailure(storageKey, e)
    return false
  }
  if (writeWithQuotaFallback(storageKey, body)) {
    const had = pending.delete(storageKey)
    saveWarned.delete(storageKey)
    clearPendingSession(storageKey)
    if (had) {
      if (pending.size === 0 && retryTimer !== null) {
        clearTimeout(retryTimer)
        retryTimer = null
      }
      refreshIssues()
    }
    return true
  }
  rememberPending(storageKey, value)
  warnWriteFailure(storageKey)
  return false
}

/** 写入一个存档；成功返回 true，失败暂存并返回 false（调用方可用它调整 UI） */
function save(key: string, value: unknown): boolean {
  return writeScoped(scopedKey(key), value)
}

export function loadQueue(): Song[] {
  return loadList<Song>(LS_QUEUE, isSong)
}

export function loadFavorites(): Song[] {
  return loadList<Song>(LS_FAVORITES, isSong)
}

export function loadPlaylists(): Playlist[] {
  // 校验粒度从「整张歌单」收细到「歌单骨架 + 内部单曲」：
  // 旧实现用 songs.every(isSong)，只要歌单里混进一条坏数据，整张歌单会被静默丢弃，
  // 之后任何一次保存都会把它永久删掉。现在保留歌单本身、只剔除坏单曲并备份原档。
  const rawList = loadList<unknown>(LS_PLAYLISTS)
  const out: Playlist[] = []
  let droppedSongs = 0
  let droppedLists = 0
  for (const p of rawList) {
    const it = p as Partial<Playlist> | null
    if (
      !it ||
      typeof it !== 'object' ||
      typeof it.id !== 'string' ||
      typeof it.name !== 'string' ||
      !Array.isArray(it.songs)
    ) {
      droppedLists++
      continue
    }
    const songs = it.songs.filter(isSong)
    droppedSongs += it.songs.length - songs.length
    out.push({ ...(it as Playlist), songs })
  }
  if (droppedSongs > 0 || droppedLists > 0) {
    try {
      const storageKey = scopedKey(LS_PLAYLISTS)
      backupCorrupt(
        storageKey,
        localStorage.getItem(storageKey),
        `丢弃 ${droppedLists} 张非法歌单、${droppedSongs} 条非法单曲`,
      )
    } catch {
      /* 备份失败不影响读取结果 */
    }
  }
  return out
}

export function loadVolume(): number {
  try {
    const storageKey = scopedKey(LS_VOLUME)
    // 会话里若有上次写失败的最新音量，优先用它（避免界面显示旧值）
    const raw = readPendingSession(storageKey) ?? localStorage.getItem(storageKey)
    // 无存档时 getItem 返回 null，Number(null) === 0 会通过下方的范围守卫，
    // 导致首启（或清空存储后）音量被读成 0 —— 界面显示「正在播放」却静音。
    // 故 null / 空串一律回退默认音量，只对真正的数字串做范围校验。
    if (raw === null || raw.trim() === '') return DEFAULT_VOLUME
    const v = Number(raw)
    return Number.isFinite(v) && v >= 0 && v <= 1 ? v : DEFAULT_VOLUME
  } catch {
    return DEFAULT_VOLUME
  }
}

export function saveQueue(queue: Song[]): boolean {
  return save(LS_QUEUE, queue)
}

/**
 * 播放模式存档。旧版本不持久化模式（每次启动都回 'order'），因此不存在需要迁移的
 * 旧值；这里仍做白名单校验，防止手改存档或未来加档后残留的非法值把引擎喂进未知分支。
 */
const PLAY_MODES: PlayMode[] = ['order', 'repeat', 'shuffle', 'loop']

export function loadMode(): PlayMode {
  try {
    const raw = localStorage.getItem(scopedKey(LS_MODE))
    return PLAY_MODES.includes(raw as PlayMode) ? (raw as PlayMode) : 'order'
  } catch {
    return 'order'
  }
}

export function saveMode(mode: PlayMode): boolean {
  const storageKey = scopedKey(LS_MODE)
  if (writeWithQuotaFallback(storageKey, mode)) {
    saveWarned.delete(storageKey)
    return true
  }
  warnWriteFailure(storageKey)
  return false
}

export function saveVolume(volume: number): boolean {
  return save(LS_VOLUME, volume)
}

export function saveFavorites(favorites: Song[]): boolean {
  return save(LS_FAVORITES, favorites)
}

export function savePlaylists(playlists: Playlist[]): boolean {
  return save(LS_PLAYLISTS, playlists)
}

// 关窗 / 切后台时再补写一次：配额若在运行期间恢复，不必等下一个 30 秒定时器
if (typeof window !== 'undefined') {
  const flushOnHide = (): void => {
    flushPendingSaves()
  }
  window.addEventListener('pagehide', flushOnHide)
  window.addEventListener('beforeunload', flushOnHide)
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') flushPendingSaves()
    })
  }
}
