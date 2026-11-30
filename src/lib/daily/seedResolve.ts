// 种子核验编排（async，只做「查上游 + 读缓存」）。
//
// 分层：
//   - `seedGuard.ts`：纯判定（标题是否可疑、搜索结果是否原曲）；
//   - `seedCache.ts`：持久缓存（7 天 / 待定 1 天 / 健康 7 天）；
//   - 本文件：拿候选 → 查缓存 → 必要时搜索 → 攒够 `limit` 个可用种子。
//
// 核验源的选择（文档实测结论）：
//   - 网易 id 用**腾讯搜索**核验：腾讯对中文歌手的前 5 条正版率高；
//   - 腾讯/酷狗 id 用**网易搜索**恢复：相似接口只认网易 songId，不恢复就用不了。
//
// 两条硬约束：
//   1. 搜索失败（超时/502）**不能**把种子判死，只能标 `unverified` 保留；
//   2. 跨源恢复只信「三重匹配」（歌名+歌手+时长），只按歌名恢复会把翻唱换成网易 id。
import type { MusicSource, Song } from '../../hooks/player/types'
import { isNonVocalTitle } from '../../hooks/player/types'
import {
  pickSeedCandidates,
  SEED_CANDIDATES,
  SEED_POOL,
  SEED_POOL_WIDE,
  SEED_SONGS,
  titleArtistKey,
} from '../recommend'
import type { SeedCandidate } from '../recommend'
import type { PlayStatsEntry } from '../playStats'
import { isSuspectSeedTitle, matchCanonical } from './seedGuard'
import { getSeedVerdict, isSeedUnhealthy, putSeedVerdict } from './seedCache'

/** 跨源候选：网易是主力，腾讯/酷狗历史经恢复后也能当种子 */
const SEED_SOURCES: MusicSource[] = ['netease', 'tencent', 'kugou']

/**
 * 单批并发核验数。
 *
 * 3 → 5 → 6（2026-11-29）：实测 12 个候选、并发 3 时要 5 秒（腾讯搜索单次 0.9~2s，
 * 4 轮串行），是「换一批等 8 秒」的最大一段。提到 6 后凑够 8 个种子最多 2 轮
 * （12 = 6 + 6），预期 2 秒级；单次日推总请求量不变（仍是每个候选最多 1 次搜索），
 * 只是把等待重叠起来。不再上调：候选池只有 12 首，且腾讯搜索对突发并发敏感。
 */
const GUARD_CONCURRENCY = 6

/** 有效种子少于这个数时，扩池重抽一轮（4 个种子 × 5 首 ≈ 20 首相似候选，是下限） */
const MIN_USABLE_SEEDS = 4

export type SeedSearch = (keyword: string, source: MusicSource) => Promise<Song[]>

export interface GuardedSeed {
  /** 统计里的原键，保留用于回溯 */
  key: string
  /** 可直接喂给 simi 的网易 id（跨源恢复时与 key 里的 id 不同） */
  neteaseId: string
  name: string
  artist: string
  duration?: number
  weight: number
  verdict: 'canonical' | 'recovered' | 'unverified'
}

export interface SeedReport {
  /** 送检候选数（含扩池那一轮） */
  candidates: number
  textRejected: number
  canonical: number
  recovered: number
  unverified: number
  rejected: number
  searchFailed: number
  unhealthy: number
  expanded: boolean
}

export interface SeedResolution {
  seeds: GuardedSeed[]
  report: SeedReport
}

function emptyReport(): SeedReport {
  return {
    candidates: 0,
    textRejected: 0,
    canonical: 0,
    recovered: 0,
    unverified: 0,
    rejected: 0,
    searchFailed: 0,
    unhealthy: 0,
    expanded: false,
  }
}

function makeSeed(
  c: SeedCandidate,
  neteaseId: string,
  verdict: GuardedSeed['verdict'],
): GuardedSeed {
  return {
    key: c.key,
    neteaseId,
    name: c.name,
    artist: c.artist,
    duration: c.duration,
    weight: c.weight,
    verdict,
  }
}

/**
 * 核验单个候选。返回 null 表示「确认不能用」（翻唱/片段/无法恢复）；
 * 返回 `unverified` 表示「无法确认，但仍可用」——网络差时这条路径保住相似通道。
 */
async function resolveOne(
  c: SeedCandidate,
  search: SeedSearch,
  report: SeedReport,
): Promise<GuardedSeed | null> {
  const key = titleArtistKey(c.name, c.artist)
  const cached = getSeedVerdict(key)

  if (cached) {
    if (cached.verdict === 'rejected') {
      report.rejected++
      return null
    }
    const neteaseId = cached.neteaseId ?? (c.source === 'netease' ? c.id : '')
    // 非网易候选没有 neteaseId 就不能当种子（缓存理论不会出现，防御旧数据）
    if (!neteaseId) {
      report.rejected++
      return null
    }
    if (isSeedUnhealthy(neteaseId)) {
      report.unhealthy++
      return null
    }
    if (cached.verdict === 'unverified') report.unverified++
    else if (cached.verdict === 'recovered') report.recovered++
    else report.canonical++
    return makeSeed(c, neteaseId, cached.verdict)
  }

  // 网易 id 用腾讯核验；腾讯/酷狗 id 用网易恢复
  const target: MusicSource = c.source === 'netease' ? 'tencent' : 'netease'
  const keyword = `${c.name} ${c.artist}`.trim()

  let hits: Song[]
  try {
    hits = await search(keyword, target)
  } catch {
    // 核验服务挂了 ≠ 种子是脏的。网易候选保留并标待定；非网易候选没有网易 id，只能用不了
    report.searchFailed++
    if (c.source === 'netease') {
      putSeedVerdict(key, 'unverified', c.id)
      report.unverified++
      return makeSeed(c, c.id, 'unverified')
    }
    report.rejected++
    return null
  }

  const match = matchCanonical(c, hits)

  if (c.source === 'netease') {
    if (match.verdict === 'rejected') {
      putSeedVerdict(key, 'rejected')
      report.rejected++
      return null
    }
    if (isSeedUnhealthy(c.id)) {
      report.unhealthy++
      return null
    }
    putSeedVerdict(key, match.verdict, c.id)
    if (match.verdict === 'canonical') report.canonical++
    else report.unverified++
    return makeSeed(c, c.id, match.verdict)
  }

  // 跨源恢复：只有三重匹配命中、且拿到了网易 id 才算恢复
  if (match.verdict === 'canonical' && match.hit?.id) {
    const neteaseId = String(match.hit.id)
    if (isSeedUnhealthy(neteaseId)) {
      report.unhealthy++
      return null
    }
    putSeedVerdict(key, 'recovered', neteaseId)
    report.recovered++
    return makeSeed(c, neteaseId, 'recovered')
  }

  // 同名同歌手但时长对不上 → 明确拒绝；搜不到/时长缺失 → 只记一次，不写死 7 天
  if (match.verdict === 'rejected') putSeedVerdict(key, 'rejected')
  report.rejected++
  return null
}

/** 对一批候选做文本层过滤 + 逐条核验，凑够 limit 即停 */
async function guardBatch(
  candidates: SeedCandidate[],
  limit: number,
  search: SeedSearch,
  report: SeedReport,
): Promise<GuardedSeed[]> {
  const out: GuardedSeed[] = []
  const seen = new Set<string>()
  const taSeen = new Set<string>()
  const clean: SeedCandidate[] = []
  for (const c of candidates) {
    const k = `${c.source}:${c.id}`
    if (seen.has(k)) continue
    seen.add(k)
    // 同一首歌的多个版本/多平台条目只核验一次：否则会把同一首重复占满种子名额，
    // 相似通道也就重复请求同一个 id（日志里「正版 9 / 通过 8」就是重复导致的）。
    const ta = titleArtistKey(c.name, c.artist)
    if (taSeen.has(ta)) continue
    taSeen.add(ta)
    if (isNonVocalTitle(c.name) || isSuspectSeedTitle(c.name)) {
      report.textRejected++
      continue
    }
    clean.push(c)
  }

  // 分批而不是一次性 Promise.all：凑够 8 个后余下的候选不必再打上游
  for (let i = 0; i < clean.length && out.length < limit; i += GUARD_CONCURRENCY) {
    const batch = clean.slice(i, i + GUARD_CONCURRENCY)
    const got = await Promise.all(batch.map((c) => resolveOne(c, search, report)))
    for (const g of got) {
      if (g && out.length < limit) out.push(g)
    }
  }
  return out
}

/**
 * 从历史里解析出可用的相似种子。
 *
 * 常见路径：12 个候选里前 8 个全部正版 → 只打 8 次搜索（命中缓存则 0 次）。
 * 历史很脏时：有效种子 <4 → 扩到 top24 再抽一轮，最多补一次，避免无限重试。
 */
export async function resolveSeeds(
  entries: PlayStatsEntry[],
  rand: () => number,
  search: SeedSearch,
  limit = SEED_SONGS,
): Promise<SeedResolution> {
  const report = emptyReport()
  const first = pickSeedCandidates(entries, SEED_CANDIDATES, rand, SEED_POOL, SEED_SOURCES)
  report.candidates = first.length
  let seeds = await guardBatch(first, limit, search, report)

  if (seeds.length >= MIN_USABLE_SEEDS) return { seeds, report }

  report.expanded = true
  const wide = pickSeedCandidates(entries, SEED_CANDIDATES, rand, SEED_POOL_WIDE, SEED_SOURCES)
  const knownKeys = new Set(first.map((c) => titleArtistKey(c.name, c.artist)))
  const extra = wide.filter((c) => !knownKeys.has(titleArtistKey(c.name, c.artist)))
  report.candidates += extra.length
  if (extra.length > 0) {
    const more = await guardBatch(extra, limit - seeds.length, search, report)
    seeds = [...seeds, ...more]
  }
  return { seeds, report }
}
