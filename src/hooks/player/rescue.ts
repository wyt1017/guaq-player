/**
 * 跨平台同名救援的**匹配层**（纯函数，无 IO、无 React、无状态）。
 *
 * 场景：某首歌在当前平台只给「试听片段」或干脆没有源，而它其实在别的平台有完整版。
 * 救援要回答的唯一问题是——**候选里哪一条才是用户点的那首歌**。
 *
 * 为什么这一层必须独立且要有回归脚本：第三方搜索**永不返回空**，
 * 只按歌名相似取首条必然播错歌（实测酷我搜「晴天 周杰伦」首条是 KTV 伴奏版、
 * 搜「起风了」首条是六首歌的串烧）。而「播错歌」比「播不了」严重得多：
 * 后者有明确提示、用户会换一首；前者播的是别人的版本、用户过很久才发现。
 *
 * 与 `isNonVocalTitle`（types.ts）的分工：那条只回答「有没有人声」；这里还要挡住
 * 现场版与翻唱——它们同样有人声，但不是用户点的那一版。
 */
import { isNonVocalTitle, keyOf, normalizeTitle } from './types'
import type { Song } from './types'

/** 时长容差：跨平台标称时长常差 1~2s；超过 5s 基本是不同版本（现场/剪辑/串烧） */
export const RESCUE_DURATION_TOLERANCE_SEC = 5

/**
 * 「缺时长信息」的排序惩罚：只影响排序、不影响是否入选。
 * 取 1.5 是为了落在「时长差 1s」（1）与「差 2s」（2）之间 —— 宁可先试一条核对得上的，
 * 也不要因为另一个平台恰好没给时长就先把它推上去。
 */
const NO_DURATION_PENALTY = 1.5

/**
 * 「换了个东西」的标记：现场 / 翻唱 / 改编 / 器乐，命中即否决。
 *
 * 词边界不能省：`\blive\b` 不会误伤 "Alive"，`\bcover\b` 不会误伤 "Discover"，
 * `\bbgm\b` 不会误伤 "bgmxxx" 这类标识符（三者都实测过）。
 * `\bdj\b` 而不是 `dj\s*版`：实测候选里有「我好想你 (DJ Vins版)」——中间夹了人名，
 * 只认紧邻的「DJ版」会放过它，而它的时长与目标只差 1s，时长关拦不住。
 */
const RESCUE_BAD_VERSION =
  /\blive\b|现场|演唱会|翻唱|\bcover\b|\bremix\b|\bdj\b|伴奏|纯音乐|instrumental|karaoke|铃声|彩铃|片段|串烧|钢琴|吉他|古筝|二胡|小提琴|大提琴|弦乐|器乐|演奏|八音盒|口琴|配乐|\bbgm\b/i

/** 拆歌手串（各平台分隔符不统一：`,` `，` `、` `/` `&`），去空白并小写 */
export function artistTokens(artists: string): string[] {
  return (artists || '')
    .split(/[,，、/&]/)
    .map((x) => x.replace(/\s+/g, '').toLowerCase())
    .filter(Boolean)
}

/** 歌手有交集；允许「苏打绿」与「苏打绿 Sodagreen」这类包含写法 */
export function hasArtistOverlap(a: string, b: string): boolean {
  const ta = artistTokens(a)
  const tb = artistTokens(b)
  for (const x of ta) for (const y of tb) if (x.includes(y) || y.includes(x)) return true
  return false
}

/**
 * 候选是否就是目标那首歌。返回 -1 = 否决，否则返回时长差（越小越可信，用于排序）。
 *
 * 四道关一道都不能省，顺序按「否决成本」从低到高排：
 *   ① 归一化曲名必须完全相等（前缀相似不算，否则「晴天」会把「晴天 (Live)」的兄弟全带进来）
 *   ② 歌手必须有交集（挡住同名不同曲：各种《默》的翻唱）
 *   ③ 非人声版否决（伴奏/纯器乐顶替原唱 = 用户听到没人声）
 *   ④ 版本标记否决（Live/翻唱/remix 是「另一个东西」）
 *   ⑤ 时长必须接近（挡住串烧、剪辑版、同名不同曲）
 *
 * ③④ 都有一个例外：**目标自己就是非人声版 / Live 时不能反过来否决所有人**，
 * 否则用户点 Live 版时救援永远失败。判据是「候选有标记而目标没有」。
 */
export function rescueScore(target: Song, cand: Song): number {
  if (!cand.name || normalizeTitle(cand.name) !== normalizeTitle(target.name)) return -1
  if (!hasArtistOverlap(target.artists, cand.artists)) return -1
  if (isNonVocalTitle(cand.name) && !isNonVocalTitle(target.name)) return -1
  if (RESCUE_BAD_VERSION.test(cand.name) && !RESCUE_BAD_VERSION.test(target.name)) return -1
  let diff = 0
  if (target.duration && target.duration > 0 && cand.duration && cand.duration > 0) {
    diff = Math.abs(target.duration - cand.duration)
    if (diff > RESCUE_DURATION_TOLERANCE_SEC) return -1
  }
  return diff
}

/**
 * 从候选池里挑出最可能是同一首歌的前 `max` 条，按时长差升序。
 *
 * 排序语义：时长差最小的优先（同曲不同平台标称时长差 0~2s，翻唱/重传常差更多）。
 * 缺时长信息的候选要加一点惩罚排在后面——不是否决，只是「没法核对」不如「对得上」
 * 可信。这一点很关键：腾讯搜索结果普遍不带 duration（`duration: undefined`），
 * 不加惩罚会让这些无法校验的条目压过酷狗那条时长完全吻合的原版。
 * 同一平台同一 id 只留一条（不同搜索结果可能重复给出同一首）。
 */
export function pickRescueCandidates(target: Song, pool: Song[], max: number): Song[] {
  const timed = target.duration && target.duration > 0
  const rankOf = (c: Song, score: number) =>
    score + (timed && c.duration && c.duration > 0 ? 0 : NO_DURATION_PENALTY)
  const seen = new Set<string>()
  return pool
    .map((c) => ({ c, score: rescueScore(target, c) }))
    .filter((x) => x.score >= 0)
    .sort((a, b) => rankOf(a.c, a.score) - rankOf(b.c, b.score))
    .filter((x) => {
      const k = keyOf(x.c)
      if (seen.has(k)) return false
      seen.add(k)
      return true
    })
    .slice(0, max)
    .map((x) => x.c)
}
