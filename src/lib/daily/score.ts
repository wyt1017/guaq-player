// 候选统一打分（纯函数，零 IO、零 React）。
//
// 为什么需要：1.12.0 之前的重排是「按位置计划从各通道贪心取 + 随机洗牌」，
// 候选之间没有优劣之分，只有「属于哪个通道」和「随机顺序」。结果是相似池那二十几首
// 反复被抽、冷门翻唱和热门原曲同权竞争、用户看到的「凭什么推这首」完全没有依据。
//
// 本模块给每个候选算一个四维加权分，在进入 `rankCandidates` 之前把池子按分预排序，
// 让贪心选取优先吃掉高分候选。四个维度：
//
//   simi      相似度：来自 simiSong / 画像歌手的歌，是「像你口味」的主信号
//   hot       热度：personalized/newsong 与 artist/songs 的 popularity 归一化，保证「当下流行」
//   fresh     新颖度：候选歌手是否在画像 heard 集合之外，压熟人、提新面孔
//   playable  可播性：命中「7 天内能播」缓存的加分、命中「已知坏」的减分
//
// 所有维度都是「加分项」，分数只为排序服务，不参与任何硬过滤——硬过滤仍由
// `rankCandidates` 的排除集与同歌手约束负责，打分只决定「同样能进的情况下谁先上」。
import type { Song } from '../../hooks/player/types'
import { primaryArtist, shuffleWith, titleArtistKey } from '../recommend'
import type { Candidate } from '../recommend'

/** 四维权重（可集中调参）。分数是相对值，只关心排序，不关心绝对大小。 */
export const SCORE_WEIGHTS = {
  simi: 1.0,
  hot: 0.6,
  fresh: 0.8,
  playable: 0.5,
} as const

/**
 * 打分上下文（由调用方注入，保持本模块纯函数、可单测）。
 *
 * - heard：画像里「有效播放过」的歌手集合（`recommend.heardArtists`）
 * - hotOf：key → 热度分（0~1，由 popularity 归一化而来，见 `hotScoreOf`）
 * - playableOf：key → 可播性（1 = 已知能播 / 0 = 未知 / -1 = 已知坏）
 */
export interface ScoreContext {
  heard: Set<string>
  /** 返回该候选的热度分（0~1），无热度信号返回 0 */
  hotOf?: (song: Song) => number
  /** 返回该候选的可播性（1 / 0 / -1），无缓存信息返回 0 */
  playableOf?: (song: Song) => number
  /** 相似通道候选额外加相似分（默认全部视为相似度 0，由通道来源决定） */
}

export interface ScoredCandidate {
  song: Song
  from: Candidate['from']
  score: number
  /** 四维分解，排查「为什么这首排前面」用 */
  parts: { simi: number; hot: number; fresh: number; playable: number }
}

/**
 * 热度归一化：把 artist/songs 的 popularity（实测 0~100）与「是否来自官方推荐」
 * 压成 0~1。冷启动/榜单候选没有 popularity 时给一个中庸的 0.5，避免它们被系统性压后。
 */
export function hotScoreOf(popularity?: number): number {
  if (typeof popularity !== 'number' || !Number.isFinite(popularity)) return 0.5
  return Math.max(0, Math.min(1, popularity / 100))
}

/**
 * 分档宽度：分数相差在此之内视为「同一档」，档内顺序由 salt 决定。
 *
 * 为什么需要它：打分是确定性的（同一批候选、同一画像 → 分数固定），而「换一批」靠
 * 递增 `salt` 重抽种子。若排序完全按分数，回环批次（连点几次换一批）会原样复现——
 * 候选没变、顺序也没变，用户看到的是「根本没换」。分档洗牌把两个维度正交化：
 *   - 档间（分数相差 ≥ TIER_WIDTH）：严格按质量，烂歌永远排不进好档；
 *   - 档内（用户体感等价的 0.4 分以内）：随 salt 洗动，换一批真有变化。
 *
 * 0.4 的取值依据：单维权重是 simi 1.0 / hot 0.6 / fresh 0.8 / playable 0.5，
 * 0.4 相当于「半档热度」或「不到一个新歌手标记」，在这个精度上两首歌对用户等价。
 */
export const TIER_WIDTH = 0.4

/**
 * 给候选打分并返回「档间降序、档内可洗牌」的副本（不改原数组）。
 *
 * 相似分按通道给：`from === 'similar'` 的候选是 simiSong 召回，天然带相似信号，
 * 给满 simi 分；其余通道不给相似分（它们靠 hot/fresh 竞争）。
 * 新鲜度：候选主歌手不在 heard 里 → 给 fresh 分；在 heard 里 → 0（熟人压后）。
 *
 * 排序分三步：
 *   1. 分数量化成档（`floor(score / TIER_WIDTH)`，负分也能稳定分档）；
 *   2. 档按分数降序排列，**档间顺序绝不改变**（质量底线）；
 *   3. 档内：有 `rand`（salt 派生）则洗牌，否则按 titleArtistKey 稳定排序（保证可复现）。
 *
 * @param rand 可选随机源。调用方应传「salt 派生」的 PRNG——同 salt 可复现，
 *             换 salt 档内顺序变化。不传则退化为纯确定性（首屏自检、无 salt 场景）。
 */
export function scoreCandidates(
  pool: Candidate[],
  ctx: ScoreContext,
  rand?: () => number,
): ScoredCandidate[] {
  const scored = pool.map((c) => {
    const simi = c.from === 'similar' ? SCORE_WEIGHTS.simi : 0
    const hot = (ctx.hotOf?.(c.song) ?? 0) * SCORE_WEIGHTS.hot
    const pa = primaryArtist(c.song.artists)
    const fresh = pa && !ctx.heard.has(pa) ? SCORE_WEIGHTS.fresh : 0
    const playable = (ctx.playableOf?.(c.song) ?? 0) * SCORE_WEIGHTS.playable
    return {
      song: c.song,
      from: c.from,
      score: simi + hot + fresh + playable,
      parts: { simi, hot, fresh, playable },
    }
  })

  // 按档分桶：Map 的插入顺序无关紧要，下面会显式按 tier 降序重排
  const buckets = new Map<number, ScoredCandidate[]>()
  for (const s of scored) {
    const tier = Math.floor(s.score / TIER_WIDTH)
    const list = buckets.get(tier)
    if (list) list.push(s)
    else buckets.set(tier, [s])
  }

  const out: ScoredCandidate[] = []
  // 档间：分数高的档在前（Math.floor 保证 tier 与 score 单调同向）
  for (const tier of [...buckets.keys()].sort((a, b) => b - a)) {
    const list = buckets.get(tier) ?? []
    if (rand) {
      out.push(...shuffleWith(list, rand))
    } else {
      list.sort((a, b) =>
        titleArtistKey(a.song.name, a.song.artists).localeCompare(
          titleArtistKey(b.song.name, b.song.artists),
        ),
      )
      out.push(...list)
    }
  }
  return out
}

/**
 * 把打分结果还原成 `rankCandidates` 能吃的形式（`Candidate[]`）。
 *
 * `rankCandidates` 内部会再做一次 `shuffleWith`，若这里已经按分排好，洗牌会打散分数顺序，
 * 让打分白费。因此调用方必须在 `rankCandidates` 里关闭随机洗牌——见 `rankCandidates`
 * 的 `rand` 参数：传一个「恒等」随机源即可让洗牌退化为原序。
 */
export function toCandidates(scored: ScoredCandidate[]): Candidate[] {
  return scored.map((s) => ({ song: s.song, from: s.from }))
}
