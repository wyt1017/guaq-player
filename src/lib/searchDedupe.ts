// 搜索页结果去重与结果行清洗（纯函数，零 DOM / 零网络）。
// 由 scripts/search-dedupe-verify.mjs（npm run search:dedupe）与 SearchPage 共用同一份实现。
import { isNonVocalTitle, queryLooksNonVocal, toHalfWidth, type Song } from '../hooks/player/types'

/**
 * 「同一版本」标题键：只抹平全半角、括号样式与空白，**保留括号里的版本副标题**。
 *
 * 旧实现直接用 normalizeTitle（把括号内容整个剥掉）当合并键，于是同一歌手的不同发行 /
 * 版本会被并成一行、先到者胜：搜「小熊 金志文」时，12-04 的官方 DJ 单曲
 * 《小熊（依然依然）》（编曲 DJ阿悦）把 11-11《男人局》的专辑原版《小熊》吞掉了——
 * 列表里只剩「金志文的嗓子 + DJ/电音编曲」那一版，用户点开听到的就不是原版
 * （2026-12-20 用户反馈「点击播放的歌曲不是原唱，而是翻唱」）。
 * 去重只应合并「同一版本在各平台的重复条目」，不应合并原版与 DJ 版 / Live 版 / 伴奏版。
 */
export function versionTitleKey(name: string): string {
  return toHalfWidth(name ?? '')
    .replace(/【/g, '[') // 全角方头括号不在 U+FF01–FF5E 区段，toHalfWidth 管不到
    .replace(/】/g, ']')
    .replace(/\s+/g, '')
    .toLowerCase()
}

/** 歌手集合键：拆开多歌手、去空白、小写、排序（跨平台写法 / 顺序不同也能对上） */
function artistKey(artists: string | undefined): string {
  return (artists ?? '')
    .split(/[,，、/&]/)
    .map((x) => x.replace(/\s+/g, '').toLowerCase())
    .filter(Boolean)
    .sort()
    .join(',')
}

/**
 * 按「同版本曲名 + 歌手」跨平台去重：同一版本在各平台出现多次时只保留一份，
 * 并把各平台来源收集到 `sources` 上；**不同版本（原版 / DJ 版 / Live / 伴奏）各自成行**。
 */
export function dedupeSongs(songs: Song[]): Song[] {
  const byTitle = new Map<string, Song>()
  for (const s of songs) {
    const titleKey = `${versionTitleKey(s.name)}\u0000${artistKey(s.artists)}`
    const src = s.source ?? 'netease'
    const existing = byTitle.get(titleKey)
    if (!existing) {
      byTitle.set(titleKey, { ...s, sources: [{ id: s.id, source: src }] })
    } else {
      const list = existing.sources ?? [{ id: existing.id, source: existing.source ?? 'netease' }]
      const merged = list.some((x) => x.source === src)
        ? list
        : [...list, { id: s.id, source: src }]
      // 伴奏/纯器乐版不得顶掉演唱版（与旧逻辑一致，只在「老的没人声、新的有人声」时换血）
      if (isNonVocalTitle(existing.name) && !isNonVocalTitle(s.name)) {
        byTitle.set(titleKey, { ...s, cover: existing.cover || s.cover, sources: merged })
      } else {
        existing.sources = merged
        if (!existing.cover && s.cover) existing.cover = s.cover
      }
    }
  }
  return Array.from(byTitle.values())
}

/**
 * 结果行清洗：伴奏 / 纯器乐 / 钢琴版等「非演唱版」在旧版去重里会被并进原曲行、自然不可见；
 * 版本各自成行之后它们会以独立行冒出来，搜索页默认把它们藏掉，
 * 只有搜索词本身在找这类版本（如「晴天 伴奏」「卡农 钢琴版」）时才保留。
 */
export function filterSearchRows(songs: Song[], keyword: string): Song[] {
  if (queryLooksNonVocal(keyword)) return songs
  return songs.filter((s) => !isNonVocalTitle(s.name))
}

/**
 * 比较键：全半角统一 + 去首尾空白 + 小写 + 去中间空白；**保留标点**。
 *
 * 保留标点是刻意的：翻唱上传者常起「周杰伦.」「周杰伦。」这类带标点的高仿艺人名，
 * 若在这里把标点也抹掉，「周杰伦.」就会和搜索词里的「周杰伦」一模一样。
 */
function hitKey(s: string): string {
  return toHalfWidth(s ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '')
}

/** 把歌手列拆成逐个艺名（分隔符与 searchDedupe.artistKey 同一套） */
function artistNamesOf(artists: string | undefined): string[] {
  return (artists ?? '')
    .split(/[,，、/&]/)
    .map(hitKey)
    .filter(Boolean)
}

/**
 * 「歌手命中搜索词」置顶：稳定分区，命中组与其余组各自保持原相对顺序。
 *
 * 为什么需要（2026-12-20 审计实测）：网易云没有版权的歌手，cloudsearch 前 50 条里
 * 没有一首原唱——搜「周杰伦 晴天」返回的是《晴天 (原唱 周杰伦) — RyaVocal》、
 * 各种 Type Beat 与「周杰伦-晴天 (DJ苏天伦版)」；「林宥嘉 说谎」前 15 条全是
 * 「说谎（cover：林宥嘉）」上传版。而合并顺序是固定的 网易云 → QQ → 酷狗，
 * 于是真原唱（QQ / 酷狗的「晴天 — 周杰伦」「说谎 — 林宥嘉」）被挤到第 13 / 16 行，
 * 用户点第一行听到的就是翻唱。
 *
 * 口径：搜索词按空白拆出 ≥2 个 token（「歌手 歌名」写法）时，凡歌手列里某个艺名
 * **完全等于**某个 token（或相邻两个 token 的拼接，照顾「Ed Sheeran」这类带空格艺名）的行
 * 整体提到最前。用完全相等而不是包含——「周杰伦.」「HF薛之谦」「周杰伦的粉丝」这类
 * 高仿名不能跟着置顶；单 token 查询分不清歌名与歌手，不重排。
 */
export function rankSearchRows<T extends Pick<Song, 'name' | 'artists'>>(
  songs: T[],
  keyword: string,
): T[] {
  const parts = toHalfWidth(keyword ?? '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .map(hitKey)
    .filter(Boolean)
  if (parts.length < 2) return songs
  const keys = new Set(parts)
  // 相邻 token 拼接：搜「Ed Sheeran Shape of You」时 token 是分开的，艺名 key 是 edsheeran
  for (let i = 0; i + 1 < parts.length; i++) keys.add(parts[i] + parts[i + 1])
  const hit: T[] = []
  const rest: T[] = []
  for (const s of songs) {
    if (artistNamesOf(s.artists).some((a) => keys.has(a))) hit.push(s)
    else rest.push(s)
  }
  return hit.length > 0 ? [...hit, ...rest] : songs
}
