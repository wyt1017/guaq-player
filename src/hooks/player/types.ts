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
}

/** 平台的 id 会冲突（不同厂同 id 是不同歌），用「平台:id」作为去重/身份主键 */
export function keyOf(song: Pick<Song, 'id' | 'source'>): string {
  return `${song.source ?? 'netease'}:${song.id}`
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
