// 跨源「同名异版」甄别的共用口径（纯函数，无 IO）。
//
// 抽出来的原因：酷我兜底 lane 与网易云「同名重搜」lane 都是「按歌名去别处找这首歌」，
// 而第三方搜索**极不精确且永不返回空**（实测搜「晴天 周杰伦」返回的 20 条里没有一条原唱）。
// 两套口径各写一遍必然漂移——改了一处忘了另一处，就会出现「这条 lane 拦住了伴奏、
// 那条放行了翻唱」。所以标记词、归一化、歌手集合只在这里定义一份。
//
// 调用方：server/sources/kuwo.ts（酷我 lane）、server/music.ts（同名重搜 pickAltCandidates）。

/** 「换了个东西」的标记：出现在标题**任意位置**即弃用 */
const BAD_VERSION_MARKERS =
  /伴奏|伴唱|卡拉ok|karaoke|off\s?vocal|instrumental|纯音乐|消音|无和声|铃声|彩铃|片段|串烧|教学|口琴|八音盒|音乐盒|remix|dj版/i

/**
 * 器乐/改编标记：**只在括号内出现**才弃用。
 *
 * 为什么不并进上面那条：`钢琴`/`吉他`/`弦乐` 这类词会出现在真实曲名里（「吉他手」），
 * 全文匹配会把那首歌永久挡在本 lane 之外。而「晴天 (钢琴版)」的标记几乎总在括号里
 * （URL 里的全角括号也常见），只查括号内容即可精准拦下纯器乐版。
 */
const BAD_BRACKET_MARKERS =
  /钢琴|吉他|古筝|二胡|笛子|箫|竖琴|小提琴|大提琴|弦乐|器乐|演奏|纯享|轻音乐|八音盒|口琴|伴奏|配乐|bgm/i

/** 解上游文本里的 HTML 实体与转义反斜杠（&nbsp; 与 \\u0026 都在实测中出现） */
export function unescText(s: string): string {
  return s
    .replace(/&nbsp;/gi, ' ')
    .replace(/\\+u([0-9a-f]{4})/gi, (_m, h: string) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\+/g, '')
}

/**
 * 归一化曲名：去括号注释 → 只留字母数字（含 CJK）→ 小写。
 * 去括号是为了让「晴天」能匹配上「晴天 (KTV版伴奏)」这类同曲异名——但单靠标题不足以判真，
 * 是否放行最终由歌手与时长共同决定。
 */
export function normTitle(s: string): string {
  return unescText(s)
    .replace(/\([^)]*\)|（[^）]*）|\[[^\]]*\]|【[^】]*】/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, '')
    .toLowerCase()
}

/** 归一化歌手串并拆成集合：酷我用 & 连接、网易云用 / 分隔，统一按多值处理 */
export function artistSet(s: string): Set<string> {
  return new Set(
    unescText(s)
      .split(/[&/,、;；]|feat\.?|ft\.?/i)
      .map((x) => x.replace(/[^\p{L}\p{N}]+/gu, '').toLowerCase())
      .filter(Boolean),
  )
}

/** 取标题里所有括号片段（半角/全角圆括号、方括号、书名号）拼成一串，用于查器乐标记 */
export function bracketNotes(s: string): string {
  const out: string[] = []
  const re = /[（([【]([^）)\]】]*)[）)\]】]/g
  let m: RegExpExecArray | null
  while ((m = re.exec(s))) out.push(m[1])
  return out.join(' ')
}

/**
 * 判断一个候选标题是否「不是这首歌的演唱版」。
 *
 * @param rawTitle 上游原始标题（**不能**先归一化，否则括号里的版本标记会被剥掉）
 * @returns true = 应弃用（伴奏 / 纯器乐 / 铃声片段…）
 */
export function isNonVocalVersion(rawTitle: string): boolean {
  // 全角归一化：上游常见「(卡拉ＯＫ版）」，不转半角会让 /卡拉ok/i 漏判
  const t = unescText(rawTitle).replace(/[\uFF01-\uFF5E]/g, (c) =>
    String.fromCharCode(c.charCodeAt(0) - 0xfee0),
  )
  if (BAD_VERSION_MARKERS.test(t)) return true
  return BAD_BRACKET_MARKERS.test(bracketNotes(t))
}

/**
 * 两个歌手集合是否有交集（任一名字相等即算）。
 *
 * 用于「歌手必须有交集」这一关：酷我常写成「周杰伦&五月天」、网易云写成「周杰伦/五月天」，
 * 拆成集合后按交集判，比字符串包含更稳（「周杰伦」不会误配「周杰伦模仿者」）。
 */
export function artistsIntersect(a: Set<string>, b: Set<string>): boolean {
  if (a.size === 0 || b.size === 0) return false
  for (const x of a) if (b.has(x)) return true
  return false
}
