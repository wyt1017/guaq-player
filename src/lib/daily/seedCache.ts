// 种子核验结果与「相似通道健康」的持久缓存（唯一 IO 层）。
//
// 为什么缓存：核验一个种子要一次搜索（0.3~1s），而版权/版本状态按周变化，不是按天。
// 缓存 7 天后，同一批候选第二天不必重新核验；「换一批」也不会把刚确认过的种子再打一遍。
//
// 与 `playability.ts` 的分工：
//   - 可播性缓存记「这首歌能不能播」；
//   - 这里的种子缓存记「这个 id 是不是原曲」，健康缓存记「这个 id 的相似接口是不是空的」。
// 三者都是**推荐排序用的派生数据**，不碰用户资产；用户在搜索里主动找歌不受影响。
//
// 作用域：沿用 `guaq.daily.*` 现有做法（不按账号分桶）。它不是听歌历史，
// 只是「7 天内这个 id 是否原曲」的公共事实；按账号分桶反而会在切号后重复核验。
const LS_SEED = 'guaq.daily.seeds'
const LS_HEALTH = 'guaq.daily.seedHealth'

/** 正版/拒绝的结论按周复用（版权与版本不会天天变） */
const TTL_MS = 7 * 24 * 60 * 60 * 1000
/** 待定的结论只留 1 天：搜索质量/网络可能只是当时不好，第二天值得重试 */
const TTL_UNVERIFIED_MS = 24 * 60 * 60 * 1000
/** 条目上限：只影响「还要不要重验」，不是业务数据，超出丢最旧的 */
const CAP = 300
/** 健康条目上限 */
const HEALTH_CAP = 200

export type SeedCacheVerdict = 'canonical' | 'recovered' | 'rejected' | 'unverified'

export interface SeedCacheEntry {
  verdict: SeedCacheVerdict
  /** 恢复/核验后可直接喂给 simi 的网易 id */
  neteaseId?: string
  at: number
}

type SeedStore = Record<string, SeedCacheEntry>
type HealthStore = Record<string, number>

function readSeeds(): SeedStore {
  try {
    const raw = localStorage.getItem(LS_SEED)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const now = Date.now()
    const out: SeedStore = {}
    for (const [k, v] of Object.entries(parsed as SeedStore)) {
      if (!v || typeof v.verdict !== 'string' || typeof v.at !== 'number') continue
      const ttl = v.verdict === 'unverified' ? TTL_UNVERIFIED_MS : TTL_MS
      if (now - v.at >= ttl) continue
      out[k] = v
    }
    return out
  } catch {
    return {}
  }
}

function writeSeeds(store: SeedStore): void {
  try {
    const entries = Object.entries(store)
    const trimmed =
      entries.length > CAP ? entries.sort((a, b) => b[1].at - a[1].at).slice(0, CAP) : entries
    localStorage.setItem(LS_SEED, JSON.stringify(Object.fromEntries(trimmed)))
  } catch {
    // 配额/隐私模式：缓存可重建，放弃即可，绝不影响生成
    try {
      localStorage.removeItem(LS_SEED)
    } catch {
      /* ignore */
    }
  }
}

function readHealth(): HealthStore {
  try {
    const raw = localStorage.getItem(LS_HEALTH)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const now = Date.now()
    const out: HealthStore = {}
    for (const [k, at] of Object.entries(parsed as HealthStore)) {
      if (typeof at !== 'number' || now - at >= TTL_MS) continue
      out[k] = at
    }
    return out
  } catch {
    return {}
  }
}

function writeHealth(store: HealthStore): void {
  try {
    const entries = Object.entries(store)
    const trimmed =
      entries.length > HEALTH_CAP
        ? entries.sort((a, b) => b[1] - a[1]).slice(0, HEALTH_CAP)
        : entries
    localStorage.setItem(LS_HEALTH, JSON.stringify(Object.fromEntries(trimmed)))
  } catch {
    try {
      localStorage.removeItem(LS_HEALTH)
    } catch {
      /* ignore */
    }
  }
}

/** 读某条种子的核验结论；过期/不存在返回 null */
export function getSeedVerdict(key: string): SeedCacheEntry | null {
  if (!key) return null
  return readSeeds()[key] ?? null
}

/** 写核验结论（同结论不重复写；结论翻转照写） */
export function putSeedVerdict(key: string, verdict: SeedCacheVerdict, neteaseId?: string): void {
  if (!key) return
  const store = readSeeds()
  const prev = store[key]
  if (prev && prev.verdict === verdict && prev.neteaseId === neteaseId) return
  store[key] = {
    verdict,
    at: Date.now(),
    ...(neteaseId ? { neteaseId } : {}),
  }
  writeSeeds(store)
}

/**
 * 相似接口对这个 id 返回 0 首 → 7 天内不再当种子。
 *
 * 只由「请求成功但结果为空」触发。网络异常/超时**不能**记进来：
 * 一次断网把种子全禁 7 天，用户会连着几天看不到相似通道。
 */
export function markSeedUnhealthy(neteaseId: string): void {
  if (!neteaseId) return
  const store = readHealth()
  store[neteaseId] = Date.now()
  writeHealth(store)
}

export function isSeedUnhealthy(neteaseId: string): boolean {
  if (!neteaseId) return false
  return neteaseId in readHealth()
}

/** 自检/调试用：清空两份缓存 */
export function clearSeedCaches(): void {
  try {
    localStorage.removeItem(LS_SEED)
  } catch {
    /* ignore */
  }
  try {
    localStorage.removeItem(LS_HEALTH)
  } catch {
    /* ignore */
  }
}

/** 自检用：当前有效条目数 */
export function seedCacheSize(): number {
  return Object.keys(readSeeds()).length
}

/** 自检用：当前健康条目数 */
export function seedHealthSize(): number {
  return Object.keys(readHealth()).length
}
