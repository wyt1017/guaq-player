// 搜索相关性过滤（纯函数，供 SearchPage 与离线校验共用）。
//
// 口径（已确认）：
//   · 关键词按空白拆成 token，忽略大小写与首尾空格；
//   · 所有 token 都必须在「标题 + 歌手名」组合中命中（例如「周杰伦 晴天」）；
//   · 过滤基准是**已提交的搜索词**，不是输入框的实时内容（由调用方保存）。
export interface SearchableSong {
  name?: string
  artists?: string
}

/** 把搜索词拆成小写 token（空串/纯空白返回空数组） */
export function keywordTokens(raw: string): string[] {
  return raw.trim().toLowerCase().split(/\s+/).filter(Boolean)
}

/** 歌曲是否命中全部 token（token 为空视为不过滤） */
export function matchesSearchTokens(song: SearchableSong, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return true
  const haystack = `${song.name ?? ''} ${song.artists ?? ''}`.toLowerCase()
  return tokens.every((t) => haystack.includes(t))
}

/** 按相关性过滤：所有 token 均在「标题 + 歌手名」组合中命中才保留 */
export function filterSongsByKeyword<T extends SearchableSong>(
  songs: readonly T[],
  rawKeyword: string,
): T[] {
  const tokens = keywordTokens(rawKeyword)
  if (tokens.length === 0) return [...songs]
  return songs.filter((s) => matchesSearchTokens(s, tokens))
}
