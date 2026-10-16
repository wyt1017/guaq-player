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

export interface LyricLine {
  time: number
  text: string
  /**
   * 译文（服务端 tlyric 字段，网易云/QQ 多数外语歌自带）。
   * 与主词按时间戳对齐后填入；无译文时缺省，界面不渲染译文行。
   */
  trans?: string
}

export type PlayMode = 'order' | 'shuffle' | 'loop'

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

/** 取源失败分类，供界面区分「只有试听片段」/「网络异常」/「接口异常」/「无音源」/「本地缓存写入失败」 */
export type UrlFailureReason = 'preview-only' | 'network' | 'upstream' | 'missing' | 'disk'

export interface UrlResult {
  /** 可直接喂给 <audio> 的地址；失败时为 null */
  url: string | null
  reason?: UrlFailureReason
}
