// 可播性缓存：记住「哪首取不到源」，下次生成时直接跳过，不再试。
//
// 为什么值得单独存一份：确认「能不能播」的唯一可靠办法是真的取一次源（0.3~2s），
// 而版权状态是按周变化的，不是按天。缓存 7 天后，同一批候选第二天不必重新验证，
// 「换一批」也不会把刚刚确认过能播/不能播的歌再打一遍上游。
//
// 实测依据（2026-11-28）：
//   - 网易 `privilege` 的 `pl`/`fee` 与可播性**无关**（热歌榜 `pl=0` 的 6 首抽样全部能播）；
//   - `st<0` 只有 20% 能播，但榜单候选 `st` 恒为 0，筛不出东西。
//   所以这里只信「真实取源结果」，不信任何标记字段。
//
// 边界：只用于「推荐排序/排除」，**不碰用户数据**。用户在搜索里主动找这首歌，
// 该播还是能播；7 天后自动重试。
const LS_KEY = 'guaq.daily.playable'
/** 版权状态按周变化，7 天够用；再长会把「最近恢复版权」的歌一直挡在外面 */
const TTL_MS = 7 * 24 * 60 * 60 * 1000
/** 条目上限：只影响「还要不要重试」，不是业务数据，超出丢最旧的 */
const CAP = 500

interface Entry {
  ok: boolean
  at: number
  /** 命中的渠道（netease-meting / kuwo / netease-alt …），排查「为什么这首能播」用 */
  via?: string
  /**
   * 「能播但不完整」——上游只给得出 30 秒试听片段（`reason='preview-only'`）。
   *
   * 单独记一档而不是并进 `ok:false`：两者对推荐的含义完全不同。
   * 试听片段当正片推出去，用户听到 30 秒就断，观感是「推荐坏了」；
   * 但它又确实能出声，不该像「彻底无源」那样被永久排除——
   * 只应在有别的选择时被换掉（见 `daily/swap.ts` 的优选顺序）。
   */
  partial?: boolean
}

type Store = Record<string, Entry>

function read(): Store {
  try {
    const raw = localStorage.getItem(LS_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const now = Date.now()
    const out: Store = {}
    for (const [k, v] of Object.entries(parsed as Store)) {
      if (!v || typeof v.ok !== 'boolean' || typeof v.at !== 'number') continue
      if (now - v.at >= TTL_MS) continue // 过期即丢，读时顺手清理
      out[k] = v
    }
    return out
  } catch {
    return {}
  }
}

function write(store: Store): void {
  try {
    const entries = Object.entries(store)
    // 超过上限：按时间丢最旧的。条目本身可重建，丢掉的代价只是「下次多探一次」。
    const trimmed =
      entries.length > CAP ? entries.sort((a, b) => b[1].at - a[1].at).slice(0, CAP) : entries
    localStorage.setItem(LS_KEY, JSON.stringify(Object.fromEntries(trimmed)))
  } catch {
    // 配额/隐私模式：缓存可重建，放弃即可，绝不影响生成
    try {
      localStorage.removeItem(LS_KEY)
    } catch {
      /* ignore */
    }
  }
}

/**
 * 已知**彻底**取不到源（7 天内）。
 *
 * 注意 `partial`（只有试听）不算 bad：它进不了这个集合，所以不会被排除出候选池，
 * 只是排序/换歌时排在有完整版的选择之后。
 */
export function isKnownBad(key: string): boolean {
  const e = read()[key]
  return !!e && e.ok === false && !e.partial
}

/** 已知只有试听片段（7 天内） */
export function isKnownPartial(key: string): boolean {
  const e = read()[key]
  return !!e && e.ok === false && e.partial === true
}

/** 已知能取到源（7 天内） */
export function isKnownGood(key: string): boolean {
  const e = read()[key]
  return !!e && e.ok === true
}

/**
 * 记录一次取源结论。
 *
 * @param ok   true = 确认能取到源；false = 确认取不到
 * @param via  命中的渠道（可选，只用于排查）
 */
export function markPlayability(key: string, ok: boolean, via?: string, partial = false): void {
  if (!key) return
  const store = read()
  const prev = store[key]
  const nextPartial = ok ? false : partial
  // 同一结论不重复写（避免无意义的 localStorage 写入）；结论翻转照写
  if (prev && prev.ok === ok && prev.partial === nextPartial && (!via || prev.via === via)) return
  store[key] = {
    ok,
    at: Date.now(),
    ...(via ? { via } : {}),
    ...(nextPartial ? { partial: true } : {}),
  }
  write(store)
}

/**
 * 把一批「已知彻底播不了」的键并进排除集（生成时用）。
 *
 * 只收 `ok:false && !partial`：只有试听的歌仍允许出现在候选池里（排序靠后），
 * 否则「所有源都只给试听」的那一类歌会被整批判死。
 */
export function knownBadKeys(): Set<string> {
  const out = new Set<string>()
  for (const [k, v] of Object.entries(read())) if (!v.ok && !v.partial) out.add(k)
  return out
}

/** 调试/自检用 */
export function clearPlayabilityCache(): void {
  try {
    localStorage.removeItem(LS_KEY)
  } catch {
    /* ignore */
  }
}

/** 调试/自检用：当前有效条目数 */
export function playabilityCacheSize(): number {
  return Object.keys(read()).length
}
