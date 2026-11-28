// 榜单曲目本地缓存（每日推荐专用）。
//
// 为什么要单独一层：日推一次要读 4 个曲风榜（算曲风占比）+ 2 个探索榜，
// 共 6 次 playlist 请求、每榜上百首。这些数据的变化频率远低于「每天」——
// 曲风分布属于周级信号（用户口味不会隔夜变），热歌榜才是日更。
// 因此分两档 TTL：曲风榜 7 天、探索榜 1 天。
//
// 复用 `RankingPage` 的 `fetchToplistSongs`，不新增任何服务端接口。
import { fetchToplistSongs } from './musicApi'
import type { Song } from '../hooks/player/types'

const LS_LISTS = 'guaq.daily.lists'
const STORE_VERSION = 1

const HOUR = 3600_000
/** 曲风榜：周级信号，7 天 */
const TTL_GENRE = 7 * 24 * HOUR
/** 探索榜：日更内容，1 天 */
const TTL_EXPLORE = 24 * HOUR

/** 曲风榜：既有榜单本身就是最可靠的曲风分类器（榜单 id 长期稳定） */
export const GENRE_LISTS: Array<{ id: number; label: string }> = [
  { id: 991319590, label: '说唱' },
  { id: 745956260, label: '欧美' },
  { id: 1978921795, label: '电音' },
  { id: 71384707, label: '古典' },
]

/** 探索榜：用来做「20% 榜单探索」与冷启动兜底 */
export const EXPLORE_LISTS: Array<{ id: number; label: string }> = [
  { id: 3778678, label: '热歌' },
  { id: 19723756, label: '飙升' },
]

interface CacheEntry {
  /** 写入时间戳（ms） */
  at: number
  songs: Song[]
}

interface CacheStore {
  v: number
  lists: Record<string, CacheEntry>
}

function emptyStore(): CacheStore {
  return { v: STORE_VERSION, lists: {} }
}

function readStore(): CacheStore {
  try {
    const raw = localStorage.getItem(LS_LISTS)
    if (!raw) return emptyStore()
    const parsed = JSON.parse(raw) as Partial<CacheStore>
    // 版本不符直接丢弃：缓存是纯派生数据，重建零成本，不值得写迁移
    if (!parsed || parsed.v !== STORE_VERSION || !parsed.lists) return emptyStore()
    const lists: Record<string, CacheEntry> = {}
    for (const [k, v] of Object.entries(parsed.lists)) {
      if (!v || !Array.isArray(v.songs) || typeof v.at !== 'number') continue
      lists[k] = { at: v.at, songs: v.songs.filter((s) => s && s.id !== undefined) }
    }
    return { v: STORE_VERSION, lists }
  } catch {
    return emptyStore()
  }
}

function writeStore(store: CacheStore): void {
  try {
    localStorage.setItem(LS_LISTS, JSON.stringify(store))
  } catch {
    // 配额超限：清空后重试一次。缓存可重建，丢掉的代价只是下次多几个请求。
    try {
      localStorage.removeItem(LS_LISTS)
      localStorage.setItem(LS_LISTS, JSON.stringify(store))
    } catch {
      /* 隐私模式等场景直接放弃缓存 */
    }
  }
}

export interface CachedList {
  id: number
  label: string
  songs: Song[]
  /** 是否命中了缓存（true 表示本次没有发请求） */
  cached: boolean
}

/** 取单个榜：命中且未过期直接返回；否则拉取并写回 */
async function getOne(
  def: { id: number; label: string },
  ttl: number,
  store: CacheStore,
): Promise<CachedList | null> {
  const key = String(def.id)
  const hit = store.lists[key]
  const fresh = hit && Date.now() - hit.at < ttl
  if (fresh && hit.songs.length > 0) {
    return { id: def.id, label: def.label, songs: hit.songs, cached: true }
  }
  try {
    const songs = await fetchToplistSongs(def.id)
    if (songs.length > 0) {
      store.lists[key] = { at: Date.now(), songs }
      return { id: def.id, label: def.label, songs, cached: false }
    }
  } catch {
    /* 落到底下的 stale 兜底 */
  }
  // 拉取失败：过期缓存也照用（总比没有强——曲风榜一周内的数据依然有代表性）
  if (hit && hit.songs.length > 0) {
    return { id: def.id, label: def.label, songs: hit.songs, cached: true }
  }
  return null
}

/** 并发拉取一组榜，失败的单榜静默丢弃（不影响其它通道） */
async function getMany(
  defs: Array<{ id: number; label: string }>,
  ttl: number,
): Promise<CachedList[]> {
  const store = readStore()
  const results = await Promise.all(defs.map((d) => getOne(d, ttl, store)))
  writeStore(store)
  return results.filter((r): r is CachedList => r !== null)
}

/** 4 个曲风榜（用于算曲风占比），7 天缓存 */
export function fetchGenreLists(): Promise<CachedList[]> {
  return getMany(GENRE_LISTS, TTL_GENRE)
}

/**
 * 临时补几个榜（按 defs 给的名字/ID），走与曲风榜同一套缓存。
 *
 * 用途：`GENRE_LISTS` 里只有说唱/欧美/电音/古典，**没有华语流行**——听华语歌的人
 * 亲和度恒为 0，曲风通道一首候选都给不出来（实测 `曲风0`），空位只能被熟悉通道吃掉。
 * 这里让编排层按榜单目录里的名字（新歌/原创/热歌…）动态补两个华语向榜。
 */
export function fetchExtraGenreLists(
  defs: Array<{ id: number; label: string }>,
): Promise<CachedList[]> {
  return getMany(defs, TTL_GENRE)
}

/** 2 个探索榜，1 天缓存 */
export function fetchExploreLists(): Promise<CachedList[]> {
  return getMany(EXPLORE_LISTS, TTL_EXPLORE)
}

/** 清空缓存（调试/「强制换一批」时可选调用） */
export function clearListCache(): void {
  try {
    localStorage.removeItem(LS_LISTS)
  } catch {
    /* ignore */
  }
}
