// 音乐领域 API（重构 P1 步骤 4）。
//
// 从 usePlayer.ts 抽出「业务级」网络调用：搜索、榜单、取源。它们统一构建在底层
// transport（musicJson）之上，不感知 store / React，可单独测试。
// 与 transport 的分层：transport 只管「怎么发请求并解析响应」，本模块管「发什么参数、
// 怎么把上游结构规整成 Song / UrlResult」。
import { MUSIC_TOKEN, musicJson } from '../hooks/player/transport'
import type { MusicSource, Song, Toplist, UrlResult } from '../hooks/player/types'
import { getAudioQuality } from '../hooks/useAudioQuality'

export async function searchSongs(
  keyword: string,
  source: MusicSource = 'netease',
): Promise<Song[]> {
  // 失败向上抛异常（网络异常/上游错误），由调用方区分「搜索失败」与「无结果」；
  // 上游返回错误/错误（非数组）同样视为失败，不能静默当作空结果。
  const json = await musicJson<
    Array<{
      id: number | string
      name?: string
      artist?: string[]
      duration?: number
      cover?: string
    }>
  >({ server: source, type: 'search', id: keyword, limit: '50' })
  if (!Array.isArray(json)) throw new Error('search upstream error')
  return json.map((s) => ({
    id: s.id,
    name: s.name || '',
    artists: (s.artist ?? []).join(', '),
    duration: s.duration && s.duration > 0 ? s.duration : undefined,
    cover: s.cover || undefined,
    source,
  }))
}

/** 排行榜目录（内置，不走上游） */
export async function fetchToplists(): Promise<Toplist[]> {
  const json = await musicJson<Toplist[]>({ server: 'netease', type: 'toplist' })
  return Array.isArray(json) ? json : []
}

/**
 * 相似歌曲（网易云 `/api/v1/discovery/simiSong`，服务端 type=simi）。
 *
 * 这是「相似曲风」唯一可信的信号：按歌曲（而非歌名关键词）做相似度，返回的多是
 * **同风格的其他歌手**。日推靠它避免「只推听过的歌手」。
 *
 * 注意上游行为：**每个种子固定返回 5 首**，`limit` 传多少都一样。所以要凑出足量候选，
 * 必须由调用方提供多个种子（见 `recommend.pickSeeds`），不能指望单次拿满。
 */
export async function fetchSimilarSongs(id: number | string): Promise<Song[]> {
  const json = await musicJson<
    Array<{
      id: number | string
      name?: string
      artist?: string[]
      duration?: number
      cover?: string
    }>
  >({ server: 'netease', type: 'simi', id: String(id), token: MUSIC_TOKEN })
  if (!Array.isArray(json)) throw new Error('simi upstream error')
  return json.map((s) => ({
    id: s.id,
    name: s.name || '',
    artists: (s.artist ?? []).join(', '),
    duration: s.duration && s.duration > 0 ? s.duration : undefined,
    cover: s.cover || undefined,
    source: 'netease',
  }))
}

/**
 * 酷狗「今日风格日推」（服务端 `type=kgStyle`）。
 *
 * 本地曲库没有 genre 字段，这条是「曲风维度」的主数据源：每个标签每天 28~30 首，
 * 匿名可用、自带 `hash`（酷狗播放主键）与时长，所以候选可以直接以 `source:'kugou'`
 * 参与播放，不必先做网易 id 映射。
 *
 * 与 `searchSongs` 的分层一致：本函数据只负责「把上游结构规整成 Song」，
 * 「用哪几个标签」在 `lib/kugouTags.ts`。
 */
export async function fetchKugouStyleSongs(tags: string[]): Promise<Song[]> {
  const list = tags.map((t) => t.trim()).filter(Boolean)
  if (list.length === 0) return []
  const json = await musicJson<
    Array<{
      id: string
      name?: string
      artist?: string[]
      duration?: number
      cover?: string
    }>
  >({ server: 'kugou', type: 'kgStyle', tags: list.join(','), token: MUSIC_TOKEN })
  if (!Array.isArray(json)) throw new Error('kgStyle upstream error')
  return json.map((s) => ({
    id: s.id,
    name: s.name || '',
    artists: (s.artist ?? []).join(', '),
    duration: s.duration && s.duration > 0 ? s.duration : undefined,
    cover: s.cover || undefined,
    source: 'kugou',
  }))
}

/** 读取某个排行榜（榜即官方歌单）的完整歌曲列表 */
export async function fetchToplistSongs(id: number): Promise<Song[]> {
  const json = await musicJson<
    Array<{
      id: number
      name?: string
      artist?: string[]
      duration?: number
      cover?: string
    }>
  >({ server: 'netease', type: 'playlist', id: String(id) })
  if (!Array.isArray(json)) throw new Error('toplist upstream error')
  return json.map((s) => ({
    id: s.id,
    name: s.name || '',
    artists: (s.artist ?? []).join(', '),
    duration: s.duration && s.duration > 0 ? s.duration : undefined,
    cover: s.cover || undefined,
    source: 'netease',
  }))
}

/**
 * 网易「推荐新音乐」（服务端 type=personalized）。
 *
 * 匿名可用的官方推荐信号：20 首推荐新音乐，是「当下在流行什么」的外部热度来源。
 * 与 fetchSimilarSongs 分层一致：本函数只负责「把上游结构规整成 Song」。
 */
export async function fetchPersonalizedNewsong(): Promise<Song[]> {
  const json = await musicJson<
    Array<{
      id: number | string
      name?: string
      artist?: string[]
      duration?: number
      cover?: string
    }>
  >({ server: 'netease', type: 'personalized', token: MUSIC_TOKEN })
  if (!Array.isArray(json)) throw new Error('personalized upstream error')
  return json.map((s) => ({
    id: s.id,
    name: s.name || '',
    artists: (s.artist ?? []).join(', '),
    duration: s.duration && s.duration > 0 ? s.duration : undefined,
    cover: s.cover || undefined,
    source: 'netease',
  }))
}

/**
 * 网易「歌手热门单曲」（服务端 type=artistSongs）。
 *
 * 用画像 top 歌手的 id 拉热门曲，返回带 `popularity`（热度打分输入）。
 * 需要在 Song 上临时挂 popularity：这里用 `(Song & { popularity?: number })` 返回，
 * 由调用方（dailyRecommend）消费后剥离。
 */
export interface ArtistSong extends Song {
  popularity?: number
}

export async function fetchArtistSongs(id: string): Promise<ArtistSong[]> {
  const json = await musicJson<
    Array<{
      id: number | string
      name?: string
      artist?: string[]
      duration?: number
      cover?: string
      popularity?: number
    }>
  >({ server: 'netease', type: 'artistSongs', id: String(id), token: MUSIC_TOKEN })
  if (!Array.isArray(json)) throw new Error('artistSongs upstream error')
  return json.map((s) => ({
    id: s.id,
    name: s.name || '',
    artists: (s.artist ?? []).join(', '),
    duration: s.duration && s.duration > 0 ? s.duration : undefined,
    cover: s.cover || undefined,
    popularity: typeof s.popularity === 'number' ? s.popularity : 0,
    source: 'netease',
  }))
}

/**
 * 取源并拿到可直接播放的地址。
 *
 * 桌面端：取源 → 完整性体检 → 下载落地全部在主进程完成，渲染层只拿到本地缓存
 * 文件的协议地址。既避免直链约 1 小时后失效，也让几十兆音频不必跨进程传输。
 *
 * Web 预览：无主进程时退回同源 /api/music 直链，仅 vite dev 中间件提供。
 */
export async function fetchSongUrl(song: Song): Promise<UrlResult> {
  const guaq = typeof window !== 'undefined' ? window.guaq : undefined
  // 音质档位在取源时才读取：改设置后下一首生效（当前在播的文件已经落地，不动它）
  const quality = getAudioQuality()

  if (guaq?.isDesktop) {
    try {
      const r = await guaq.resolveAudio({
        id: song.id,
        name: song.name,
        artist: song.artists,
        duration: song.duration ?? 0,
        source: song.source ?? 'netease',
        quality,
      })
      console.debug(
        `[dbg] resolveAudio 返回 ok=${r.ok} reason=${r.reason ?? 'n/a'} path=${r.path ?? '(无)'}`,
      )
      if (r.ok && r.path) return { url: guaq.audioUrl(r.path), degraded: r.degraded }
      return { url: null, reason: r.reason ?? 'upstream' }
    } catch {
      // IPC 本身失败（主进程未响应/通道异常）属于传输层问题，归 network。
      // 若归 upstream，界面会显示「音源接口异常，稍后再试」，而用户真正该做的
      // 是检查连接——文案会把人引向错误的排查方向。上游业务失败走上面的
      // r.reason 分支，不会落到这里。
      return { url: null, reason: 'network' }
    }
  }

  try {
    const json = await musicJson<{ url?: string; reason?: string }>({
      server: song.source ?? 'netease',
      type: 'url',
      id: String(song.id),
      // 携带歌名/歌手，供服务端在网易云取不到源时跨平台重搜（提升可播覆盖率）
      name: song.name,
      artist: song.artists,
      // 携带 duration 供服务端做完整性体检（判断直链是完整歌曲还是十几秒试听片段）
      duration: String(song.duration || 0),
      // 音质档位：服务端据此调整 gdstudio 请求档位与候选通道顺序（见 server/music.ts）
      quality,
      token: MUSIC_TOKEN,
    })
    if (json.url) {
      // 直链是跨域 CDN：包一层同源代理（vite 中间件 /api/audio），否则 Web Audio
      // 频谱图会因 CORS 把输出归零——有声与频谱只能二选一，走代理则两者兼得
      const u = String(json.url)
      return { url: `/api/audio?u=${encodeURIComponent(u)}&t=${MUSIC_TOKEN}` }
    }
    // 403 + reason=preview-only 表示上游只给得出试听片段（版权受限）
    return { url: null, reason: json.reason === 'preview-only' ? 'preview-only' : 'missing' }
  } catch {
    return { url: null, reason: 'network' }
  }
}
