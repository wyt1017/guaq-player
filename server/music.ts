// 音乐 API 服务端：基于 @meting/core 走网易云 eapi 加密接口（Android 客户端 UA），
// 可在 Node 侧正常搜索 / 取音源 / 取歌词，绕过老接口的跨域与海外 IP 封锁。
//
// 取源采用多级回退：官方 eapi → gdstudio 中继 → injahow 中继 → 网易云同名重搜。
// 各级都失败时返回空 url，由前端决定跳过或提示。

import Meting from '@meting/core'
import aesjs from 'aes-js'
import { createHash } from 'node:crypto'

type Json = Record<string, unknown>

interface EapiRequest {
  url: string
  body: unknown
}
interface NeteaseSong {
  id: string | number
  name?: string
  al?: { name?: string; picUrl?: string }
  ar?: Array<{ name?: string }>
  dt?: number
}

// 支持的音乐源平台。
// netease 走官方 eapi（含取源多级回退）；tencent/kugou 仅用其搜索/歌单/封面做曲库补充，
// 取源走下方各自的自研直链接口（@meting/core 1.6.1 在这两平台的 urlDecode 取源有缺陷）。
const SERVERS = ['netease', 'tencent', 'kugou']
const TYPES = ['search', 'song', 'album', 'artist', 'playlist', 'lrc', 'url', 'pic', 'toplist']

// url/lrc 接口的访问令牌（前端同源请求携带，避免接口被外部无谓调用）。
// 主进程 audio:resolve 直接调用 handleMusicRequest，需自行携带同一令牌，故导出。
export const MUSIC_TOKEN = 'guaq-player-2026'

// meting 内部请求不受控，外层包一个 promise 超时：上游挂起时 handleMusicRequest
// 也能及时返回（走 502），避免渲染层「取源中…」/ 主进程 handler 永久挂起。
// 超时不中止底层请求，仅让 handler 先返回，最坏多消耗一次在途上游请求。
const METING_TIMEOUT_MS = 15_000

function withTimeout<T>(p: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('upstream timeout')), METING_TIMEOUT_MS)
    p.then(
      (v) => {
        clearTimeout(t)
        resolve(v)
      },
      (e) => {
        clearTimeout(t)
        reject(e)
      },
    )
  })
}

// ── 官方排行榜清单 ──
// 网易云的排行榜在底层就是一批官方固定歌单（id 长期稳定），歌单内容本身随榜更新。
// 这里维护一份常见榜的元数据，前端展示列表；点进某个榜后复用 playlist 接口拉取歌曲。
// 排序按日常使用频率，id 为该榜对应的官方歌单 id。
const TOPLISTS: Array<{ id: number; name: string; desc: string }> = [
  { id: 3778678, name: '热歌榜', desc: '云音乐热歌榜：每日更新' },
  { id: 3779629, name: '新歌榜', desc: '新歌榜：周内新歌官方榜，每日更新' },
  { id: 19723756, name: '飙升榜', desc: '飙升榜：每日热度上升最快的前 100 首' },
  { id: 2884035, name: '原创榜', desc: '原创榜：独立原创音乐人官方榜，每周四更新' },
  { id: 1978921795, name: '电音榜', desc: '电子音乐官方榜，每周五更新' },
  { id: 71384707, name: '古典榜', desc: '古典音乐官方榜，每周四更新' },
  { id: 991319590, name: '中文说唱榜', desc: '中文说唱作品官方榜，每周五更新' },
  { id: 745956260, name: '欧美榜', desc: '欧美音乐官方榜，每周更新' },
]
// 榜单封面没有固定直链，统一在 front 端兜底为空图，这里不预存 cover。

// ── 音源短缓存（进程内） ──
// 背景：自动切歌 + 手动切歌会产生大量重复的取源请求，且取源链路慢、失败率高。
// 这里给最终直链加一个极短 TTL 的缓存，显著降低重复取源与 4xx 峰值。
// 刻意保持最简单的「值 + TTL」模型，不引入并发去重：最坏也只是重复打一次上游，
// 行为与无缓存一致，绝不引入新 Bug。仅缓存成功结果，失败不写入以便下次重试。
const URL_CACHE_TTL_MS = 30_000
const urlCache = new Map<string, { url: string; expire: number }>()

function cacheGet(key: string): string | undefined {
  const hit = urlCache.get(key)
  if (!hit) return undefined
  if (hit.expire < Date.now()) {
    urlCache.delete(key)
    return undefined
  }
  return hit.url
}

function cacheSet(key: string, url: string) {
  urlCache.set(key, { url, expire: Date.now() + URL_CACHE_TTL_MS })
  // 兜底清理：避免长期运行后 Map 无限增长（正常 TTL 内已逐出，这里只清残留）
  if (urlCache.size > 200) {
    for (const [k, v] of urlCache) if (v.expire < Date.now()) urlCache.delete(k)
  }
}

// ── 国内中转型接口 ──
// 网易云官方 eapi 在海外/数据中心出口下对取源接口风控常返回空，
// gdstudio / injahow 由国内服务器取源并返回可直连的 CDN 地址，作为主要回退。
const GDSTUDIO = 'https://music-api.gdstudio.xyz/api.php'

async function gdJson(path: string): Promise<Json | null> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 8000)
  try {
    const res = await fetch(`${GDSTUDIO}${path}`, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: ctrl.signal,
    })
    if (!res.ok) return null
    return (await res.json()) as Json
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

// gdstudio 取源：官方 eapi 失败后的第一道回退
async function gdstudioUrl(id: string): Promise<string> {
  const j = await gdJson(`?types=url&id=${encodeURIComponent(id)}&source=netease&br=128`)
  return j?.url ? String(j.url) : ''
}

// injahow 网易中继：type=url 对普通歌曲 302 到网易 CDN（取 Location 直链）；
// 少量歌曲直接 200 返回音频字节（此时把端点本身作为代理播放地址返回）。
async function injahowUrl(id: string): Promise<string> {
  const endpoint = `https://api.injahow.cn/meting/?server=netease&type=url&id=${encodeURIComponent(id)}`
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 10000)
  try {
    const res = await fetch(endpoint, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: ctrl.signal,
      redirect: 'manual',
    })
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('Location')
      return loc ? String(loc) : ''
    }
    if (!res.ok) return ''
    const ct = res.headers.get('Content-Type') || ''
    if (ct.includes('json')) {
      const j = (await res.json()) as { url?: string }
      return j.url ? String(j.url) : ''
    }
    if (/^audio\/|octet-stream/.test(ct)) return endpoint
    return ''
  } catch {
    return ''
  } finally {
    clearTimeout(timer)
  }
}

// ── 腾讯(QQ音乐) 取源 ──
// @meting/core 1.6.1 的 tencent urlDecode 会一次请求 7 个码率档的 vkey，且依赖
// midurlinfo 与 songMID 严格对齐，实测经常整体返回空。这里复刻其底层连调用更稳：
// 先取首歌的 file/type，再对单个首选码率发起 vkey.GetVkeyServer，直接拼直链。
// 匿名( uin=0 )即可，VIP 曲目依然拿不到完整音源，但普通曲目可稳定覆盖。
function tencentUrl(mid: string): Promise<string> {
  return _qqJson(mid, 320)
}

async function tencentVkey(
  songmid: string,
  type: string,
  codec: string,
  ext: string,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<string> {
  const guid = String(Math.floor(1e10 * Math.random()))
  const filename = `${codec}${songmid}.${ext}`
  const req = {
    req_0: {
      module: 'vkey.GetVkeyServer',
      method: 'CgiGetVkey',
      param: {
        guid,
        songmid: [songmid],
        filename: [filename],
        songtype: [type],
        uin: 0,
        loginflag: 0,
        platform: '20',
      },
    },
  }
  const vUrl = `https://u.y.qq.com/cgi-bin/musicu.fcg?format=json&platform=yqq.json&needNewCode=0&data=${encodeURIComponent(JSON.stringify(req))}`
  const res = await fetch(vUrl, { headers, signal })
  if (!res.ok) return ''
  const j = (await res.json()) as {
    req_0?: { data?: { sip?: string[]; midurlinfo?: Array<{ purl?: string }> } }
  }
  const info = j?.req_0?.data?.midurlinfo?.[0]
  if (info?.purl) return `${j.req_0?.data?.sip?.[0] || ''}${info.purl}`
  return ''
}

// ── 酷狗 取源 ──
// @meting/core 的 kugou legacy 取源读的是 data[0].relate_goods，与实际响应结构不符。
// 这里改为：先经 get_res_privilege 拿候选 hash，对每个候选逐个走 trackercdn 取直链。
// 匿名哈希即覆盖绝大多数普通曲目；取源失败返回空，由上层走缓存/回退。
function kugouUrl(hash: string): Promise<string> {
  return _kugou(hash)
}

// 这两个平台仅作曲库补充，无需对外导出。
async function _qqJson(mid: string, _br: number): Promise<string> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 10000)
  const qqHeaders = {
    'User-Agent': 'QQ%E9%9F%B3%E4%B9%90/54409 CFNetwork/901.1 Darwin/17.6.0 (x86_64)',
    Referer: 'http://y.qq.com',
  }
  try {
    const detailUrl = `https://c.y.qq.com/v8/fcg-bin/fcg_play_single_song.fcg?songmid=${encodeURIComponent(mid)}&platform=yqq&format=json`
    const songReq = await fetch(detailUrl, { headers: qqHeaders, signal: ctrl.signal })
    if (!songReq.ok) return ''
    const detail = (await songReq.json()) as {
      data?: Array<{ mid: string; type: string; file: Record<string, number | string> }>
    }
    const song = detail?.data?.[0]
    if (!song?.file || !song.mid) return ''
    // 文件名/直链必须用 file.media_mid（而非 songmid），否则 vkey 服务端返回 code:10006。
    const mediaMid = (song.file.media_mid as string) || song.mid
    const tries = [
      ['size_320mp3', 'M800', 'mp3'],
      ['size_128mp3', 'M500', 'mp3'],
      ['size_192aac', 'C600', 'm4a'],
      ['size_96aac', 'C400', 'm4a'],
    ]
    for (const [sizeKey, codec, ext] of tries) {
      if (typeof song.file[sizeKey] !== 'number' || (song.file[sizeKey] as number) <= 0) continue
      const uri = await tencentVkey(mediaMid, String(song.type), codec, ext, qqHeaders, ctrl.signal)
      if (uri) return uri
    }
  } catch {
    /* 主源失败，返回空走回退 */
  } finally {
    clearTimeout(timer)
  }
  return ''
}

async function _kugou(hash: string): Promise<string> {
  const pr = await fetch('http://media.store.kugou.com/v1/get_res_privilege', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      relate: '1',
      userid: '0',
      vip: '0',
      appid: '1000',
      token: '',
      behavior: 'download',
      area_code: '1',
      clientver: '8990',
      resource: JSON.stringify([{ id: 0, type: 'audio', hash }]),
    }).toString(),
  }).then(
    (r) =>
      r.json() as Promise<{
        data?: Array<{
          url?: string
          hash?: string
          relate_goods?: Array<{ hash?: string; url?: string }>
        }>
      }>,
  )
  const data = pr?.data?.[0]
  if (!data) return ''
  if (data.url) return data.url
  const hashes = [data.hash, ...(data.relate_goods || []).map((g) => g.hash)].filter(
    Boolean,
  ) as string[]
  for (const h of hashes) {
    const track = await fetch(
      `http://trackercdn.kugou.com/i/v2/?hash=${encodeURIComponent(h)}&key=${createHash('md5')
        .update(h + 'kgcloudv2')
        .digest('hex')}&pid=3&behavior=play&cmd=25&version=8990`,
    ).then((r) => r.json() as Promise<{ url?: string | string[] }>)
    const u = track?.url
    if (u) return Array.isArray(u) ? u[0] : u
  }
  return ''
}

// 跨源回退：用「歌名 + 歌手」在网易云重搜同曲目的其他上传版本，返回候选直链列表。
// 背景：gdstudio 上游现已只支持 netease/joox 搜索，且 joox 搜得到却取不到直链
// （types=url 返回空 url），原「酷我以歌搜歌」跨源方案彻底失效；改为主源受限时
// 重搜网易云的其他资源——翻唱、重传、现场版常不受同一份版权限制。
// 返回列表而非单条，是为了让上层逐条做完整性体检——遇到试听片段时继续尝试下一条。
async function crossServerFallback(
  name: string,
  artist: string,
  excludeId: string,
): Promise<string[]> {
  const keyword = `${name} ${artist}`.trim() || name
  const list = await gdJson(
    `?types=search&source=netease&name=${encodeURIComponent(keyword)}&count=20&pages=1&br=128`,
  )
  if (!Array.isArray(list)) return []
  const urls: string[] = []
  for (const it of (list as Json[]).slice(0, 5)) {
    const nid = it?.url_id ?? it?.id
    if (nid == null || (typeof nid !== 'string' && typeof nid !== 'number')) continue
    if (String(nid) === excludeId) continue
    const url = await gdstudioUrl(String(nid))
    if (url && !urls.includes(url)) urls.push(url)
  }
  return urls
}

// ── 音源完整性体检 ──
// 背景：多个源在受限曲目上会返回「试听片段」而非完整歌曲（实测网易云 eapi 的
// jd-musicrep-ts 路径统一给 ~480~720KB，播放十几秒即断）。PLAN.md 阶段 1.0 要求
// 取源时校验完整性并自动重试下一个源。
//
// 判定方式：用「字节数 ÷ 期望字节数」的比值，而非固定字节阈值。
// 期望字节数 = duration(秒) × 16000（128kbps 音频的标称字节率）。
// 依据实测 22 首样本：
//   完整音频 ratio = 0.53 ~ 1.66（低码率 0.53，高码率 1.66）
//   试听片段 ratio = 0.10 ~ 0.34
// 两者之间存在 0.34 ~ 0.53 的干净空档，取 0.42 为界：既不误伤最低码率的完整音频，
// 也能稳定拦下所有片段。
//
// 为什么不用固定 600KB 阈值：那样会把 duration 短（<60s）的完整音频误判为片段，
// 也会把 duration 长但被压到低码率的完整音频误判。ratio 是与歌曲自身长度无关的量。
const PREVIEW_RATIO_THRESHOLD = 0.42

/**
 * 按字节数判定是否为试听片段。供主进程 audio:resolve 在下载落地后复检，
 * 与取源环节的 isPreviewClip 共用同一阈值，避免两处标准漂移。
 */
export function isPreviewSize(len: number, durationSec: number): boolean {
  // duration 未知（0）时无法做标定，保守放行，交由播放器自身行为兜底
  if (!durationSec || durationSec <= 0) return false
  if (len <= 0) return false
  return len / (durationSec * 16000) < PREVIEW_RATIO_THRESHOLD
}

// ratio 低于阈值即判定为试听片段。
// 返回 true = 片段，应弃用并尝试下一个候选源。
async function isPreviewClip(url: string, durationSec: number): Promise<boolean> {
  // duration 未知（0）时无法做标定，保守放行，交由播放器自身行为兜底
  if (!durationSec || durationSec <= 0) return false
  let len: number
  try {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 8000)
    try {
      const head = await fetch(url, { method: 'HEAD', signal: ctrl.signal })
      if (!head.ok) return false
      len = Number(head.headers.get('Content-Length') || 0)
    } finally {
      clearTimeout(timer)
    }
  } catch {
    // HEAD 失败不代表音频不可用（部分 CDN 不响应 HEAD），不拦截
    return false
  }
  return isPreviewSize(len, durationSec)
}

// 针对 netease provider 做两处适配：
// 1. eapi 加密：@meting/core 默认用 Node crypto 的 createCipheriv，在此显式替换为
//    aes-js 纯 JS 实现，避免不同 Node 版本下 AES-ECB 的行为差异导致取源失败；
// 2. 搜索结果格式：补全 duration / cover，供前端直接使用。
function patchNetease(meting: Meting) {
  const provider = meting.provider
  if (!provider || provider.name !== 'netease') return
  const proto = Object.getPrototypeOf(provider) as {
    __patchedEapi?: boolean
    eapiEncrypt?: (req: EapiRequest) => EapiRequest
  }
  if (!proto.__patchedEapi) {
    proto.__patchedEapi = true
    proto.eapiEncrypt = (req: EapiRequest): EapiRequest => {
      const bodyStr = JSON.stringify(req.body)
      const path = req.url.replace(/https?:\/\/[^/]+/, '')
      const sign = createHash('md5').update(`nobody${path}use${bodyStr}md5forencrypt`).digest('hex')
      const payload = `${path}-36cd479b6b5-${bodyStr}-36cd479b6b5-${sign}`
      const key = Buffer.from('e82ckenh8dichen8', 'utf8')
      const padded = aesjs.padding.pkcs7.pad(Buffer.from(payload, 'utf8'))
      // 注意写法：new 只能作用于 ModeOfOperation.ecb 本身。若写成
      // `new aesjs.ModeOfOperation.ecb(key).encrypt(padded)`，JS 会把 new 的作用对象
      // 解析为 ecb(key).encrypt(padded) 的返回值，而 ecb(key) 未经 new 调用会直接抛错。
      const ecb = new aesjs.ModeOfOperation.ecb(key)
      const encrypted = ecb.encrypt(padded)
      req.url = req.url.replace('/api/', '/eapi/').replace('http://', 'https://')
      req.body = { params: Buffer.from(encrypted).toString('hex').toUpperCase() }
      return req
    }
  }
  provider.format = (t: NeteaseSong) => {
    const al = t.al || {}
    return {
      id: t.id,
      name: t.name,
      artist: (t.ar || []).map((a) => a.name),
      album: al.name || '',
      url_id: t.id,
      lyric_id: t.id,
      duration: t.dt ? Math.round(t.dt / 1000) : 0,
      cover: al.picUrl ? al.picUrl.replace(/^http:\/\//, 'https://') : '',
      source: 'netease',
    }
  }
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      // 仅缓存成功响应；错误响应禁缓存，避免「修复后仍返回旧错误」
      'Cache-Control': status === 200 ? 'public, max-age=300' : 'no-store',
      'Access-Control-Allow-Origin': '*',
    },
  })
}

export async function handleMusicRequest(query: URLSearchParams): Promise<Response> {
  const server = query.get('server') || 'netease'
  const type = query.get('type') || 'search'
  const id = (query.get('id') || '').trim()
  const name = (query.get('name') || '').trim()
  const artist = (query.get('artist') || '').trim()

  if (!SERVERS.includes(server)) return json({ error: 'invalid server' }, 400)
  if (!TYPES.includes(type)) return json({ error: 'invalid type' }, 400)
  if (!id && type !== 'toplist') return json({ error: 'missing id' }, 400)
  if (type === 'url' || type === 'lrc') {
    if (query.get('token') !== MUSIC_TOKEN) return json({ error: 'unauthorized' }, 401)
  }

  // 排行榜目录：无需 id，直接返回内置榜单清单
  if (type === 'toplist') {
    return json(TOPLISTS)
  }

  // 取源结果短缓存：命中直接返回（跳过整条上游链路）
  const cacheKey = `${server}:${id}:${name}:${artist}`
  if (type === 'url') {
    const cached = cacheGet(cacheKey)
    if (cached !== undefined) return json({ url: cached })
  }

  const meting = new Meting(server)
  patchNetease(meting)
  meting.format(true)

  let raw: string
  try {
    switch (type) {
      case 'search': {
        const limit = Number(query.get('limit') || 12)
        if (server === 'kugou') {
          // 酷狗：meting format 会丢掉 album_id / duration，且其 pic() 依赖的
          // getSongInfo imgUrl 已不稳定（常返回空或歌手头像）。改用原始搜索
          // 响应自行组装，并按专辑去重调专辑信息接口取真实专辑封面。
          meting.format(false)
          const rawText = await withTimeout(meting.search(id, { type: 1, limit }))
          meting.format(true)
          type KugouItem = {
            hash?: string
            songname?: string
            filename?: string
            singername?: string
            album_name?: string
            album_id?: number | string
            duration?: number
          }
          let info: KugouItem[] = []
          try {
            info = (JSON.parse(rawText) as { data?: { info?: KugouItem[] } })?.data?.info ?? []
          } catch {
            info = []
          }
          const coverCache = new Map<string, Promise<string>>()
          const albumCover = (albumId: string): Promise<string> => {
            let p = coverCache.get(albumId)
            if (!p) {
              p = fetch(
                `http://mobilecdn.kugou.com/api/v3/album/info?albumid=${encodeURIComponent(albumId)}`,
                {
                  headers: { 'User-Agent': 'IPhone-8990-searchSong' },
                },
              )
                .then((r) => r.json() as Promise<{ data?: { imgurl?: string } }>)
                .then((j) => (j.data?.imgurl || '').replace('{size}', '240'))
                .catch(() => '')
              coverCache.set(albumId, p)
            }
            return p
          }
          const list = await Promise.all(
            info.map(async (t) => ({
              id: String(t.hash || ''),
              name: String(t.songname || t.filename || ''),
              artist: String(t.singername || '')
                .split('、')
                .filter(Boolean),
              album: String(t.album_name || ''),
              duration: Number(t.duration) > 0 ? Number(t.duration) : 0,
              cover: t.album_id ? await albumCover(String(t.album_id)) : '',
              source: 'kugou',
            })),
          )
          return json(list)
        }
        raw = await withTimeout(meting.search(id, { type: 1, limit }))
        break
      }
      case 'song':
        raw = await withTimeout(meting.song(id))
        break
      case 'album':
        raw = await withTimeout(meting.album(id))
        break
      case 'artist':
        raw = await withTimeout(meting.artist(id))
        break
      case 'playlist':
        raw = await withTimeout(meting.playlist(id))
        break
      case 'url':
        // tencent/kugou 的 meting urlDecode 有缺陷（见上方自研取源注释）：
        // 容忍其抛错或返回空，由下方候选链里的自研直链兜底。
        raw = await withTimeout(meting.url(id, 128)).catch(() => 'null')
        break
      case 'lrc':
        raw = await withTimeout(meting.lyric(id))
        break
      case 'pic': {
        const p = JSON.parse(await withTimeout(meting.pic(id, 300))) as { url?: string }
        return json({ url: p.url || '' })
      }
      default:
        return json({ error: 'unsupported' }, 400)
    }
  } catch (e) {
    return json({ error: 'upstream error', detail: String(e) }, 502)
  }

  let data: Record<string, unknown> | null
  try {
    data = JSON.parse(raw) as Record<string, unknown>
  } catch {
    data = null
  }

  if (type === 'url') {
    // tencent/kugou 不再单独短路：让它们的自研直链作为候选进入下方「质量优先 +
    // 完整性体检」的公共链路。这样即使两平台的直链接口对某曲目返回空/VIP 受限，
    // 也能继续回退到网易云同名重搜与国内中继，取到完整音源；同时保留平台直链优先。
    // （自研直链见上方 tencentUrl/kugouUrl 注释，meting 对这两平台取源有缺陷。）
    let durationSec = Number(query.get('duration') || 0)
    if (!durationSec) {
      try {
        const detail = JSON.parse(await withTimeout(meting.song(id))) as Record<string, unknown>
        const d = Number(detail?.duration || 0)
        if (Number.isFinite(d) && d > 0) durationSec = d
      } catch {
        /* 保持 0，走保守放行 */
      }
    }

    // 候选源按「质量优先」排序，逐个校验：官方 eapi 最可靠但常给片段，
    // 国内中继与网易云同名重搜作为回退。任一候选通过体检即返回。
    // tencent/kugou 优先走各自的自研直链（vkey / tracker），meting 对这两个
    // 平台的取源有缺陷；其返回的直链也排在候选前列。
    const eapiUrl = data?.url ? String(data.url) : ''
    const candidates: Array<{ url: string; via: string }> = []
    // 平台自研直链优先：tencent 走 vkey，kugou 走 tracker；netease 走官方 eapi。
    if (server === 'tencent') candidates.push({ url: await tencentUrl(id), via: 'tencent-vkey' })
    if (server === 'kugou') candidates.push({ url: await kugouUrl(id), via: 'kugou-tracker' })
    if (eapiUrl) candidates.push({ url: eapiUrl, via: 'netease-eapi' })
    // gdstudio / injahow 都是网易云系中继，只对 netease 的歌曲 id 有效；
    // 对 tencent/kugou 的 mid/hash 会白白多两次无效上游请求，故仅网易云开启。
    if (server === 'netease') {
      candidates.push({ url: await gdstudioUrl(id), via: 'gdstudio' })
      candidates.push({ url: await injahowUrl(id), via: 'injahow' })
    }
    // 关键词（歌名+歌手）同名重搜：主源受限时用另一首重传/现场版补位，
    // 对 tencent/kugou 而言这正是缺失直链时真正管用的回退，故保留。
    if (name) {
      for (const u of await crossServerFallback(name, artist, id)) {
        candidates.push({ url: u, via: 'netease-alt' })
      }
    }

    let previewRejected = 0
    for (const c of candidates) {
      if (!c.url) continue
      const url = c.url
        .replace(/^http:\/\//, 'https://')
        .replace('://m7c.', '://m7.')
        .replace('://m8c.', '://m8.')
      if (await isPreviewClip(url, durationSec)) {
        previewRejected += 1
        continue
      }
      cacheSet(cacheKey, url)
      return json({ url, via: c.via })
    }

    // 全部候选都取到了直链、却全是试听片段：如实回报「只有片段」，
    // 让前端能区分「版权受限拿不到完整版」与「网络/上游异常」，
    // 而不是笼统地当作没找到源。
    if (previewRejected > 0) {
      return json({ url: '', reason: 'preview-only', rejected: previewRejected }, 403)
    }
    return json({ url: '' })
  }

  if (type === 'lrc') return json({ lyric: data?.lyric || '', tlyric: data?.tlyric || '' })

  // 搜索结果补封面：netease 的 patchNetease 已在 format 里带 cover，
  // 腾讯 meting format 只给 pic_id（专辑 mid），在此模板拼接补 cover；
  // 酷狗已在 search 分支自行组装（含封面），不会走到这里。
  if (type === 'search' && Array.isArray(data)) {
    await Promise.all(
      data.map(async (it) => {
        const r = it as Record<string, unknown>
        if (r.cover || r.pic_url) return
        const picId = String(r.pic_id ?? '')
        if (!picId) return
        if (server === 'tencent') {
          // 腾讯封面 = 专辑 mid 拼接（纯模板，无上游请求）
          r.cover = `https://y.gtimg.cn/music/photo_new/T002R300x300M000${picId}.jpg?max_age=2592000`
        }
      }),
    )
  }

  return json(data)
}
