// 播放器共享类型与轻量工具。从 usePlayer.ts 抽出，供 store 壳 / engine / queueStore /
// library / musicApi 等模块共用，避免各模块为拿类型而互相 import 造成循环依赖。
//
// 本文件是重构第一层（P1 步骤 1）：**纯位置搬移，零行为变更**——内容与 usePlayer.ts
// 原定义逐字一致，仅改了所在文件。usePlayer.ts 仍重导出这些符号，对外 API 不变。

/** 音源平台。netease 为主源；tencent/kugou 做曲库补充 */
export type MusicSource = 'netease' | 'tencent' | 'kugou'

export const SOURCE_LABEL: Record<MusicSource, string> = {
  netease: '网易云',
  tencent: 'QQ音乐',
  kugou: '酷狗',
}

export const SOURCE_LIST: MusicSource[] = ['netease', 'tencent', 'kugou']

export interface Song {
  /** 平台 id。netease 为纯数字；tencent 为 mid、kugou 为 hash（字母数字串） */
  id: number | string
  name: string
  artists: string
  /** 秒 */
  duration?: number
  cover?: string
  /** 该歌曲来自哪个平台，缺省视为网易云 */
  source?: MusicSource
  /**
   * 跨平台去重后收集到的全部来源（同一首歌在各平台的 id/source）。
   * 仅搜索结果去重时填充；非搜索产生的 Song（队列/收藏）通常为 undefined。
   */
  sources?: Array<{ id: number | string; source: MusicSource }>
}

/** 平台的 id 会冲突（不同厂同 id 是不同歌），用「平台:id」作为去重/身份主键 */
export function keyOf(song: Pick<Song, 'id' | 'source'>): string {
  return `${song.source ?? 'netease'}:${song.id}`
}

/**
 * 归一化曲名用于跨平台去重。同一首歌在网易云/QQ/酷狗的标题常带不同后缀：
 * 「 (Live)」「 (伴奏)」「 (Live版)」「 - 某演唱会」「 (feat. xxx)」等，
 * 仅按 name===name 比对会把同歌判成不同歌、按 id 比对又会因平台 id 不同而漏掉。
 * 这里去掉括号/破折号后缀、半角全角统一、去空白，得到可比较的「裸曲名」。
 */
export function normalizeTitle(name: string): string {
  return (
    name
      .replace(/[(（[【].*?[)）\]】]/g, '') // 去括号及内部内容（Live/伴奏/feat. 等）
      // 曲名里的「 - 」/「—」/「~」多半是版本后缀（现场版/原声等），取分隔前的主名
      .split(/[－—~～-]/)[0]
      // 全角字符（U+FF01–FF5E）转半角：统一平移 -0xFEE0，随后去空白不影响比对
      .replace(/[\uFF01-\uFF5E]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
      .replace(/\s+/g, '') // 去所有空白
      .toLowerCase()
  )
}

export function sameSong(
  a?: Pick<Song, 'id' | 'source'> | null,
  b?: Pick<Song, 'id' | 'source'> | null,
): boolean {
  return !!a && !!b && keyOf(a) === keyOf(b)
}

/**
 * 「非演唱版」标题判定：伴奏 / 卡拉OK / 纯器乐等**没有原唱人声**的版本。
 *
 * 用途只有一个：搜索结果去重时决定同一首歌保留哪一条（见 SearchPage 的 dedupeSongs）。
 * 上游对同一首歌常同时返回「晴天」与「晴天 (伴奏)」，二者归一化后完全同键、歌手也相同，
 * 谁先到就留谁 —— 上游把伴奏排在前面时，用户点开听到的就是「只有伴奏、没有人声」。
 *
 * 与服务端 `server/music.ts` 的 `isNonVocalVersion` 同源同口径（那边用于取源回退的同名
 * 重搜甄别）。跨进程无法共享模块（server 侧带 node:crypto / @meting/core，不能进渲染层
 * bundle），所以两处各写一份，**改动必须同步**。
 */
const NON_VOCAL_MARKERS =
  /伴奏|伴唱|卡拉ok|karaoke|off\s?vocal|instrumental|纯音乐|消音|无和声|铃声|彩铃|教学|口琴|八音盒|音乐盒/i
const INSTRUMENTAL_BRACKET_MARKERS =
  /钢琴|吉他|古筝|二胡|笛子|箫|竖琴|小提琴|大提琴|弦乐|器乐|演奏|纯享|轻音乐|八音盒|口琴|伴奏|配乐|bgm/i

/**
 * 全角字母/数字/标点 → 半角（U+FF01–FF5E 平移 -0xFEE0）。
 *
 * 上游标题里的全角很常见：「一个诺言 (卡拉ＯＫ版）」。不归一化的话
 * `/卡拉ok/i` 匹配不到全角 ＯＫ，伴奏/卡拉OK 版会被当成正常歌曲推出来——
 * 这是实测（2026-11-28 日推第 1 首就是「一个诺言 (卡拉OK版）」）暴露的漏洞。
 */
export function toHalfWidth(s: string): string {
  return s.replace(/[\uFF01-\uFF5E]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
}

export function isNonVocalTitle(name: string): boolean {
  if (!name) return false
  // 先做全角归一化再判定：正则里的标记词都是半角写法
  const n = toHalfWidth(name)
  if (NON_VOCAL_MARKERS.test(n)) return true
  // 器乐/改编标记只查括号内容：「吉他手」是真实曲名，不能因为含「吉他」就被当成器乐版
  const brackets = n.match(/[（([【][^）)\]】]*[）)\]】]/g)
  return brackets?.some((b) => INSTRUMENTAL_BRACKET_MARKERS.test(b)) ?? false
}

/**
 * 搜索词本身在找「非演唱版」（「晴天 伴奏」「卡农 钢琴版」）时为 true。
 *
 * 搜索页默认隐藏伴奏 / 纯器乐结果行（见 `lib/searchDedupe.filterSearchRows`）——
 * 旧实现是靠去重把它们并进原曲行里「顺手吞掉」；现在版本各自成行，必须显式隐藏。
 * 用户主动搜这类版本时放行，与 `isNonVocalTitle` 共用同一份标记词表。
 */
export function queryLooksNonVocal(query: string): boolean {
  const n = toHalfWidth(query ?? '')
  return NON_VOCAL_MARKERS.test(n) || INSTRUMENTAL_BRACKET_MARKERS.test(n)
}

export interface LyricLine {
  time: number
  text: string
  /**
   * 译文（服务端 tlyric 字段，网易云/QQ 多数外语歌自带）。
   * 与主词按时间戳对齐后填入；无译文时缺省，界面不渲染译文行。
   */
  trans?: string
}

/**
 * 播放模式（对齐网易云 PC / 酷狗 SDK 的四档）。
 *
 * - order  顺序播放：按队列顺序播，**最后一首播完就停**，不绕回队首
 * - repeat 列表循环：顺序播完回到第一首继续
 * - shuffle 随机播放：洗牌序，一轮内不重复（伪随机，与网易云一致）
 * - loop   单曲循环
 *
 * 历史上 order 一档曾是「取模回卷」（实际是列表循环）却对外叫「顺序播放」，
 * 名实不符；拆成两个档位后，语义靠 pickNext / next / prev / peekNextSongs 共同兑现。
 */
export type PlayMode = 'order' | 'repeat' | 'shuffle' | 'loop'

/** 自建歌单。收藏列表(favorites)即默认歌单「我的收藏」，不在此列 */
export interface Playlist {
  id: string
  name: string
  songs: Song[]
}

export interface Toplist {
  id: number
  name: string
  desc?: string
}

/**
 * 取源失败分类，供界面区分「只有试听片段」/「网络异常」/「接口异常」/「无音源」/
 * 「本地缓存写入失败」/「取源超时」。
 *
 * `timeout` 独立于 `network`：它表示「上游没报错，只是迟迟没结果，被我们按预算掐掉了」。
 * 文案必须不一样——network 该引导查连接，timeout 该引导重试或换网络。
 */
export type UrlFailureReason =
  'preview-only' | 'network' | 'upstream' | 'missing' | 'disk' | 'timeout'

export interface UrlResult {
  /** 可直接喂给 <audio> 的地址；失败时为 null */
  url: string | null
  reason?: UrlFailureReason
  /** true = 高品质档下先用标准音质起播（目标音质在后台落盘，就绪后自动切源） */
  degraded?: boolean
}
