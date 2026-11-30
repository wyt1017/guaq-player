// 批次可播性探测（四态判定 + 同通道补位）。
//
// 与旧实现的关系：1.10.0 只探「入选的酷狗曲目」（`replaceUnplayableKugou`），
// 网易/腾讯入选曲从未探测，替补队列也不探。本文件把那段逻辑泛化：
//
//   classifyProbeResponse  纯函数：上游返回 → ok / partial / dead / unknown
//   chooseReplacement      纯函数：同通道 → 异歌手 → 跳过已知坏/试听
//   probeAndReplace        编排：预算、并发、写缓存、替换、留空、出报告
//
// **四态里最重要的是 `unknown`**。旧实现 `catch → dead` 在只探 6 首酷狗时还能接受；
// 探测面扩到 8~11 首后，一次断网就会把整批写进「7 天内播不了」的缓存，
// 用户接下来一周都看不到这些歌。所以：只有上游**明确答复**（有 url / preview-only /
// 空 url）才写缓存，超时、502、抛异常一律 `unknown`，不写、不换。
import type { Song } from '../../hooks/player/types'
import { keyOf } from '../../hooks/player/types'
import { splitArtists } from '../playStats'
import { titleArtistKey } from '../recommend'
import type { Candidate, CandidateSource, RankedSong } from '../recommend'

export type ProbeState = 'ok' | 'partial' | 'dead' | 'unknown'

export interface ProbeResult {
  state: ProbeState
  /** 命中的渠道（服务端 `via`），只用于排查「为什么这首能播」 */
  via?: string
}

/** 首批最多探测的曲目数（酷狗曲目无条件计入） */
export const PROBE_LIMIT = 8
/** 探测并发：6 路摊薄延迟，又不至于把上游打成突发 */
export const PROBE_CONCURRENCY = 6
/**
 * 单条探测上限；超时记 unknown，不写缓存。
 *
 * 2.5s → 1.8s（2026-11-29）：探测是「换一批」的第二大耗时段（8 首并发 6 实测 2.9s），
 * 而超时的那些几乎全是走到同名重搜的慢歌。超时只影响**本次结论**：unknown 不写缓存、
 * 不换歌，播放时仍会重新取源，能播的照常能播。因此把等待预算收紧到 1.8s，
 * 用「少等一秒」换「少一次无效探测」，比让整批都等 2.5s 更划算。
 */
export const PROBE_TIMEOUT_MS = 1800
/** 替补最多再验几首：为可能用不上的候选付取源成本不划算 */
export const REPLACE_PROBE_LIMIT = 3
/** 单个失败位最多尝试几个替补（防止池子被一个坏位抽干） */
const MAX_REPLACE_TRIES = 6

export interface PlayabilityReport {
  /** 命中「7 天内已知能播」、跳过探测的数量 */
  cachedSkip: number
  /** 实际探测数（含替补探测） */
  probed: number
  replacedDead: number
  replacedPartial: number
  /** 确认 dead 且没有可用替补，整位留空 */
  droppedDead: number
  /** 只有试听、但没有完整版替补，保留原曲 */
  partialKept: number
  /** 探测结果不确定（超时/网络），或替补未验证就上桌；两种情况都不写缓存 */
  unknown: number
  /** 最终缺位数（= droppedDead） */
  missing: number
}

/**
 * 上游返回 → 四态。
 *
 * 服务端 `type=url` 的约定（`server/music.ts`）：
 *   - 有源：`{ url, via }`
 *   - 只有试听：`{ url:'', reason:'preview-only' }`（403）
 *   - 彻底没源：`{ url:'' }`
 *   - 上游异常：`{ error:'upstream error' }`（502）——这**不是**「这首歌播不了」，
 *     只是这次没问到，必须记 unknown
 */
export function classifyProbeResponse(json: unknown): ProbeResult {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return { state: 'unknown' }
  const o = json as { url?: unknown; reason?: unknown; error?: unknown; via?: unknown }
  if (typeof o.error === 'string' && o.error) return { state: 'unknown' }
  if (typeof o.url === 'string' && o.url.length > 0) {
    return { state: 'ok', via: typeof o.via === 'string' ? o.via : undefined }
  }
  if (o.reason === 'preview-only') {
    return { state: 'partial', via: typeof o.via === 'string' ? o.via : undefined }
  }
  if (typeof o.url === 'string') return { state: 'dead' }
  return { state: 'unknown' }
}

export interface ReplacementQuery {
  /** 失败位原本的通道（同通道优先） */
  want: CandidateSource
  /** 失败曲目的歌手（优先换不同歌手：同版权方常一起失效） */
  failedArtists: string[]
  /** 已在本批/已被选用的 key 与 titleArtistKey */
  used: Set<string>
  isBad: (key: string) => boolean
  isPartial: (key: string) => boolean
  /** true = 只接受完整版（试听位换歌时用）；false = 死位可以接受试听 */
  needFull: boolean
}

function normNames(s: string): string[] {
  return splitArtists(s || '').map((a) => a.trim().toLowerCase())
}

/**
 * 从替补池里选一个候选（不改池子，由调用方负责移除）。
 *
 * 四级优先：**不同歌手 + 同通道** → 不同歌手异通道 → 同歌手同通道 → 同歌手异通道。
 *
 * 「换不同歌手」排在「同通道」前面，理由与 `swap.ts` 一致：一首歌取不到源往往不是
 * 这一首的问题，同专辑/同版权方的歌常一起失效；用同歌手的另一首补位很可能立刻再失败一次。
 * 配比失真只是统计上 ±1，连着失败两次是用户能直接看到的「又跳了一首」。
 */
export function chooseReplacement(pool: Candidate[], q: ReplacementQuery): Candidate | null {
  const ok = (c: Candidate, sameChannel: boolean, diffArtist: boolean): boolean => {
    if (sameChannel && c.from !== q.want) return false
    if (q.used.has(keyOf(c.song)) || q.used.has(titleArtistKey(c.song.name, c.song.artists))) {
      return false
    }
    const k = keyOf(c.song)
    if (q.isBad(k)) return false
    if (q.needFull && q.isPartial(k)) return false
    if (diffArtist) {
      const names = normNames(c.song.artists)
      if (names.some((n) => q.failedArtists.includes(n))) return false
    }
    return true
  }
  for (const diff of [true, false]) {
    for (const same of [true, false]) {
      const hit = pool.find((c) => ok(c, same, diff))
      if (hit) return hit
    }
  }
  return null
}

export interface ProbeDeps {
  probe: (song: Song) => Promise<ProbeResult>
  mark: (key: string, ok: boolean, via?: string, partial?: boolean) => void
  isGood: (key: string) => boolean
  isBad: (key: string) => boolean
  isPartial: (key: string) => boolean
  limit?: number
  concurrency?: number
  replaceLimit?: number
}

async function safeProbe(deps: ProbeDeps, song: Song): Promise<ProbeResult> {
  try {
    return await deps.probe(song)
  } catch {
    return { state: 'unknown' }
  }
}

/** 限并发跑一批；返回顺序与 items 一致 */
async function runLimited<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length)
  let cursor = 0
  const workers = Array.from(
    { length: Math.min(Math.max(1, concurrency), items.length) },
    async () => {
      while (true) {
        const i = cursor++
        if (i >= items.length) return
        out[i] = await fn(items[i])
      }
    },
  )
  await Promise.all(workers)
  return out
}

/**
 * 探测本批前 N 首（酷狗优先），对确认 dead/partial 的位用替补换掉。
 *
 * 输入 `head` 是排好序的本批，`pool` 是替补候选（第 21 名之后 + 曲风榜兜底）。
 * 返回新的 head/pool 与报告；`head` 可能变短（确认 dead 且无替补时整位留空）。
 */
export async function probeAndReplace(
  headIn: RankedSong[],
  poolIn: Candidate[],
  deps: ProbeDeps,
): Promise<{ head: RankedSong[]; pool: Candidate[]; report: PlayabilityReport }> {
  const head = headIn.slice()
  const pool = poolIn.slice()
  const limit = deps.limit ?? PROBE_LIMIT
  const concurrency = deps.concurrency ?? PROBE_CONCURRENCY
  let replaceBudget = deps.replaceLimit ?? REPLACE_PROBE_LIMIT

  const report: PlayabilityReport = {
    cachedSkip: 0,
    probed: 0,
    replacedDead: 0,
    replacedPartial: 0,
    droppedDead: 0,
    partialKept: 0,
    unknown: 0,
    missing: 0,
  }

  // ── 1. 选探测位：酷狗无条件优先，其余从第 1 首往后补足 ──
  for (const r of head) {
    if (deps.isGood(keyOf(r.song))) report.cachedSkip++
  }
  const probeIdx: number[] = []
  for (let i = 0; i < head.length; i++) {
    if (head[i].song.source !== 'kugou') continue
    if (deps.isGood(keyOf(head[i].song))) continue
    probeIdx.push(i)
  }
  for (let i = 0; i < head.length && probeIdx.length < limit; i++) {
    if (probeIdx.includes(i)) continue
    if (deps.isGood(keyOf(head[i].song))) continue
    probeIdx.push(i)
  }

  // ── 2. 并发探测 + 只对明确结论写缓存 ──
  const states = new Map<number, ProbeState>()
  const results = await runLimited(probeIdx, concurrency, async (i) => ({
    i,
    r: await safeProbe(deps, head[i].song),
  }))
  for (const { i, r } of results) {
    report.probed++
    states.set(i, r.state)
    const k = keyOf(head[i].song)
    if (r.state === 'ok') deps.mark(k, true, r.via)
    else if (r.state === 'partial') deps.mark(k, false, r.via, true)
    else if (r.state === 'dead') deps.mark(k, false, r.via)
    else report.unknown++
  }

  // ── 3. 替换/留空 ──
  const used = new Set<string>()
  for (const r of head) {
    used.add(keyOf(r.song))
    used.add(titleArtistKey(r.song.name, r.song.artists))
  }

  const dropped = new Set<number>()
  for (const [pos, state] of states) {
    if (state !== 'dead' && state !== 'partial') continue
    const failed = head[pos].song
    const needFull = state === 'partial'
    const failedArtists = normNames(failed.artists)
    const query: ReplacementQuery = {
      want: head[pos].from,
      failedArtists,
      used,
      isBad: deps.isBad,
      isPartial: deps.isPartial,
      needFull,
    }

    let accepted: Candidate | null = null
    for (let tries = 0; tries < MAX_REPLACE_TRIES; tries++) {
      const cand = chooseReplacement(pool, query)
      if (!cand) break
      const at = pool.indexOf(cand)
      if (at >= 0) pool.splice(at, 1)
      const k = keyOf(cand.song)

      if (deps.isBad(k)) continue
      if (deps.isPartial(k)) {
        if (needFull) continue
        accepted = cand
        break
      }
      if (deps.isGood(k)) {
        accepted = cand
        break
      }

      if (replaceBudget <= 0) {
        // 预算用完：接受未验证候选，但绝不写缓存（它只是「还没确认坏」）
        report.unknown++
        accepted = cand
        break
      }

      replaceBudget--
      report.probed++
      const r = await safeProbe(deps, cand.song)
      if (r.state === 'ok') {
        deps.mark(k, true, r.via)
        accepted = cand
        break
      }
      if (r.state === 'partial') {
        deps.mark(k, false, r.via, true)
        if (!needFull) {
          accepted = cand
          break
        }
        continue
      }
      if (r.state === 'dead') {
        deps.mark(k, false, r.via)
        continue
      }
      // 替补探测也不确定：接受但不写缓存
      report.unknown++
      accepted = cand
      break
    }

    if (!accepted) {
      // 试听位没有完整版替补 → **保留原曲**（30 秒也比空着强）；
      // 只有确认 dead 的位才留空。
      if (state === 'dead') {
        dropped.add(pos)
        report.droppedDead++
      } else {
        report.partialKept++
      }
      continue
    }

    head[pos] = { song: accepted.song, from: accepted.from, slot: pos }
    used.add(keyOf(accepted.song))
    used.add(titleArtistKey(accepted.song.name, accepted.song.artists))
    if (state === 'dead') report.replacedDead++
    else report.replacedPartial++
  }

  // ── 4. 去掉留空位并重排 slot（slot 只用于调试/探索位自检） ──
  const finalHead: RankedSong[] = []
  for (let i = 0; i < head.length; i++) {
    if (dropped.has(i)) continue
    finalHead.push({ ...head[i], slot: finalHead.length })
  }
  report.missing = dropped.size
  return { head: finalHead, pool, report }
}
