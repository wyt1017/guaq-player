// 搜索结果相关性过滤（纯函数，零 IO）。
//
// 为什么需要：三个平台的搜索都是模糊匹配 —— 搜一个根本不存在的词，上游照样会返回
// 49~123 首「大概相关」的曲目。原样端出去的结果是：用户搜「zzzz」却看到一屏无关的歌，
// 角标还写着「共 N 首」，而「没找到相关歌曲」这个空态永远不会出现。
//
// 口径刻意宽松（宁可多留，不可错杀）：
//   · 关键词按空白拆成若干 token，**任一** token 出现在「歌名 + 歌手」里即算相关；
//   · 比对前双方做同一套归一：全角转半角、转小写、去掉空白与标点符号；
//   · 不做繁简转换 —— 没有可靠的映射表，硬转反而会错杀。
//
// 取舍：上游若靠别名 / 拼音命中（搜 "jay chou" 命中「周杰伦」），字面比对会判为不相关，
// 此时显示「没找到」而不是端出一屏无关结果 —— 与本次要修的问题同向，可接受。
import type { Song } from '../hooks/player/types'

/** 比对用归一化：全角转半角 + 转小写 + 去空白与标点符号 */
export function normForMatch(s: string): string {
  return s
    .replace(/[\uFF01-\uFF5E]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
}

/** 关键词按空白拆 token，归一化后丢弃空串 */
export function keywordTokens(keyword: string): string[] {
  return keyword.split(/\s+/).map(normForMatch).filter(Boolean)
}

/** 该曲是否与关键词相关；关键词为空时不过滤（调用方本就不该搜空词） */
export function isRelevantSong(song: Pick<Song, 'name' | 'artists'>, keyword: string): boolean {
  const tokens = keywordTokens(keyword)
  if (tokens.length === 0) return true
  const hay = normForMatch(`${song.name ?? ''}${song.artists ?? ''}`)
  return tokens.some((t) => hay.includes(t))
}

/** 按相关性过滤，**保持原有顺序**（合并顺序与去重语义都不归这里管） */
export function filterRelevantSongs<T extends Pick<Song, 'name' | 'artists'>>(
  songs: T[],
  keyword: string,
): T[] {
  return songs.filter((s) => isRelevantSong(s, keyword))
}
