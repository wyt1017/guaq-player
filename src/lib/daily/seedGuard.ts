// 种子身份校验（纯函数层，零 IO、零网络）。
//
// 背景（2026-11-28 实测，见 docs/日推两项改造方案.md §3.1）：
//   history 里可能存着翻唱/盗版片段的 id。`pickSeeds` 只校验 "netease:" 前缀和数字 id，
//   于是 `simiSong(脏 id)` 按音频指纹找相似，返回的是完全无关的歌。
//   实测：用《晴天（原唱 周杰伦）》RyaVocal 的 id 当种子，相似返回《大梦想家》等。
//
// 校验分三层，本文件只做前两层的判定（第三层「simi 健康」在 seedCache.ts）：
//   ① 文本层：标题带「伴奏/原唱/翻唱/Live…」→ 直接不进核验；
//   ② 身份层：同名 + 同歌手 + 时长接近，三者同时成立才算原曲。
//
// 为什么用「同名 + 歌手交集 + 时长」而不是只比歌名：实测「晴天 周杰伦」前 5 条
// 全是翻唱/片段，只比歌名会把它们全放行。三个判据各自都能拦住一批，缺一条就会漏。
import { normalizeTitle, toHalfWidth } from '../../hooks/player/types'
import type { Song } from '../../hooks/player/types'
import { splitArtists } from '../playStats'
import type { SeedCandidate } from '../recommend'

/** 时长容差（秒）：正版在不同平台可能差 1~2s；超过 5s 基本是重新编曲/片段 */
export const SEED_DURATION_TOLERANCE = 5

/**
 * 「可疑版本」标记，**只查括号内容**。
 *
 * 不查全文的原因：`Live Forever`、`原唱` 出现在真实曲名里的情况虽少，但一旦误杀
 * 就是「用户常听的歌永远当不了种子」。括号是版本后缀最稳定的位置。
 */
const SUSPECT_BRACKET =
  /原唱|翻唱|cover|女声|男声|dj|live|现场|演唱会|片段|试听|重制|remix|伴奏|纯享/i

/**
 * 标题是否像「非原曲版本」。
 *
 * 与 `isNonVocalTitle` 分工：后者是**全局口径**（伴奏/卡拉OK/器乐，搜索去重与取源
 * 甄别共用）；这里只针对「种子」补充翻唱/Live/片段等标记，两者叠加使用。
 */
export function isSuspectSeedTitle(name: string): boolean {
  if (!name) return false
  const n = toHalfWidth(name)
  const brackets = n.match(/[（([【][^）)\]】]*[）)\]】]/g)
  return !!brackets?.some((b) => SUSPECT_BRACKET.test(b))
}

/** 歌手名归一化：全角转半角、去空白、小写 */
function normArtist(name: string): string {
  return toHalfWidth(name).replace(/\s+/g, '').toLowerCase()
}

/**
 * 两组歌手是否有交集。
 *
 * 容忍长短写法（「G.E.M.邓紫棋」与「邓紫棋」），与 dailyRecommend 的 `artistMatches`
 * 同口径；合作曲只要有一位重合就算同一首歌。
 */
export function hasArtistIntersection(a: string, b: string): boolean {
  const left = splitArtists(a || '')
    .map(normArtist)
    .filter(Boolean)
  const right = splitArtists(b || '')
    .map(normArtist)
    .filter(Boolean)
  return left.some((x) => right.some((y) => x === y || x.includes(y) || y.includes(x)))
}

export type SeedMatchVerdict = 'canonical' | 'rejected' | 'unverified'

/** 搜索结果里参与判定的字段（跨源恢复时还要用 id） */
export type SeedSongHit = Pick<Song, 'id' | 'name' | 'artists' | 'duration'>

export interface SeedMatchResult {
  verdict: SeedMatchVerdict
  /** 命中的那条（核验成功/待定时给出，跨源恢复时用它取网易 id） */
  hit?: SeedSongHit
}

/**
 * 在搜索结果里判断「候选那首歌」是不是原曲。
 *
 * 判定顺序（顺序不能换）：
 *   1. 歌名归一化后**必须完全相等**，否则 `unverified`（不能因为搜不到就判死；
 *      上游搜索质量差时把好种子丢掉，比保留一个待定种子更糟）。
 *   2. 歌名相等但**歌手无交集** → `rejected`（同名异歌手/翻唱）。
 *   3. 时长缺失 → `unverified`（老存档没有 duration，不能按 0 处理）。
 *   4. 歌名+歌手都对，时长差 > 5s → `rejected`（片段/重编曲）。
 *
 * 「时长差」只在歌名完全相等时才参与判死：标题带后缀的版本会先被文本层或
 * 归一化处理，不应该因为「时长差 90s」误杀一首歌名本就不同的歌。
 */
export function matchCanonical(
  candidate: Pick<SeedCandidate, 'name' | 'artist' | 'duration'>,
  hits: SeedSongHit[],
): SeedMatchResult {
  const target = normalizeTitle(candidate.name || '')
  if (!target) return { verdict: 'rejected' }

  const titleHits = hits.filter((h) => normalizeTitle(h.name || '') === target)
  if (titleHits.length === 0) return { verdict: 'unverified' }

  const artistHits = titleHits.filter((h) => hasArtistIntersection(candidate.artist, h.artists))
  if (artistHits.length === 0) return { verdict: 'rejected' }

  const dur = candidate.duration
  if (!dur || !Number.isFinite(dur) || dur <= 0)
    return { verdict: 'unverified', hit: artistHits[0] }

  const withDur = artistHits.filter((h) => !!h.duration && h.duration > 0)
  // 候选有时长、但搜索侧全缺时长：无法确认，保留待定而不是判死
  if (withDur.length === 0) return { verdict: 'unverified', hit: artistHits[0] }

  const close = withDur.find(
    (h) => Math.abs((h.duration as number) - dur) <= SEED_DURATION_TOLERANCE,
  )
  return close ? { verdict: 'canonical', hit: close } : { verdict: 'rejected' }
}
