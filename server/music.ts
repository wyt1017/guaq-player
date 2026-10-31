// 音乐 API 服务端：基于 @meting/core 走网易云 eapi 加密接口（Android 客户端 UA），
// 可在 Node 侧正常搜索 / 取音源 / 取歌词，绕过老接口的跨域与海外 IP 封锁。
//
// 取源采用多级回退：官方 eapi → gdstudio 中继 → injahow 中继 → 网易云同名重搜。
// 各级都失败时返回空 url，由前端决定跳过或提示。

import Meting from '@meting/core'
import aesjs from 'aes-js'
import { createHash } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'

type Json = Record<string, unknown>

/**
 * 判断 IP 字面量是否属于私网 / 本机（SSRF 防护，DNS 解析后的复检用）。
 * 与 electron/mediaProtocol.ts、vite.config.ts 的 isPrivateHost 同源：
 * 先还原 IPv4-mapped IPv6，再按网段判定。
 */
export function isPrivateAddress(host: string): boolean {
  const ip = host
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
  // IPv4-mapped IPv6（::ffff:7f00:1 / ::ffff:127.0.0.1）先还原成点分十进制
  if (ip.startsWith('::ffff:')) {
    const rest = ip.slice(7)
    if (isIP(rest) === 4) return isPrivateAddress(rest)
    const m = rest.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i)
    if (m) {
      const hi = parseInt(m[1], 16)
      const lo = parseInt(m[2], 16)
      return isPrivateAddress(`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`)
    }
  }
  if (ip === 'localhost' || ip.endsWith('.localhost') || ip === '::1' || ip === '0.0.0.0')
    return true
  const v = isIP(ip)
  if (v === 4) {
    const [a, b] = ip.split('.').map(Number)
    if (a === 127 || a === 0 || a === 10) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 169 && b === 254) return true // 含云元数据 169.254.169.254
    if (a === 100 && b >= 64 && b <= 127) return true // CGNAT 100.64/10
    return false
  }
  if (v === 6) return /^f[cd]/i.test(ip) || /^fe[89ab]/i.test(ip) || ip === '::'
  return false
}

/**
 * 目标 URL 的「解析后」地址复检，专治 DNS rebinding（P0-2）。
 *
 * 为什么必须做：入口处的字面量校验（isPrivateHost）只能看域名字符串，
 * 而 `127.0.0.1.nip.io` / `sslip.io` 这类通配 DNS 会把任意公网域名解析到内网 IP，
 * 字面量看着是公网、实际连的是 127.0.0.1。这里在真正发起请求前先把域名解析成 IP，
 * 任一解析结果落在私网即拒绝，堵住「校验时机 vs 连接时机」的断层。
 *
 * 注意：纯 DNS 复检仍无法完全消除 TOCTOU（解析与连接之间理论上可被再次改写），
 * 但已把攻击成本从「改一行 URL」提高到「控制权威 DNS 并抢在毫秒级窗口内 rebind」。
 * IP 字面量无需解析，直接判段。
 */
export async function assertPublicTarget(raw: string): Promise<boolean> {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return false
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
  const host = u.hostname.replace(/^\[|\]$/g, '')
  if (isIP(host)) return !isPrivateAddress(host)
  let addrs: Array<{ address: string }>
  try {
    addrs = await lookup(host, { all: true })
  } catch {
    return false // 解析不了的目标直接拒绝，不做「解析失败即放行」的宽松处理
  }
  if (addrs.length === 0) return false
  return addrs.every((a) => !isPrivateAddress(a.address))
}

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
const TYPES = [
  'search',
  'song',
  'album',
  'artist',
  'playlist',
  'lrc',
  'url',
  'pic',
  'toplist',
  'simi',
]

// url/lrc 接口的访问令牌（前端同源请求携带，避免接口被外部无谓调用）。
// 主进程 audio:resolve 直接调用 handleMusicRequest，需自行携带同一令牌，故导出。
export const MUSIC_TOKEN = 'guaq-player-2026'

// meting 内部请求不受控，外层包一个 promise 超时：上游挂起时 handleMusicRequest
// 也能及时返回（走 502），避免渲染层「取源中…」/ 主进程 handler 永久挂起。
// 超时不中止底层请求，仅让 handler 先返回，最坏多消耗一次在途上游请求。
const METING_TIMEOUT_MS = 15_000

/**
 * 网易云 eapi 请求用的 UA。
 * 必须是**安卓客户端**标识：eapi 走的是客户端协议，桌面/浏览器 UA 会被风控
 * 直接拒（返回空或 code 250），而 eapi 加密本身与 UA 无关，只是网关按 UA 分流。
 */
const NETBASE_UA =
  'Mozilla/5.0 (Linux; Android 9; MI 8 Build/PKQ1.180729.001; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/74.0.3729.136 Mobile Safari/537.36'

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
const urlCache = new Map<string, { url: string; via: string; expire: number }>()

function cacheGet(key: string): { url: string; via: string } | undefined {
  const hit = urlCache.get(key)
  if (!hit) return undefined
  if (hit.expire < Date.now()) {
    urlCache.delete(key)
    return undefined
  }
  return { url: hit.url, via: hit.via }
}

function cacheSet(key: string, url: string, via: string) {
  urlCache.set(key, { url, via, expire: Date.now() + URL_CACHE_TTL_MS })
  // 兜底清理：避免长期运行后 Map 无限增长（正常 TTL 内已逐出，这里只清残留）
  if (urlCache.size > 200) {
    for (const [k, v] of urlCache) if (v.expire < Date.now()) urlCache.delete(k)
  }
}

// ── 国内中转型接口 ──
// 网易云官方 eapi 在海外/数据中心出口下对取源接口风控常返回空，
// gdstudio / injahow 由国内服务器取源并返回可直连的 CDN 地址，作为主要回退。
const GDSTUDIO = 'https://music-api.gdstudio.xyz/api.php'

// gdstudio 请求码率必须 ≥320，**绝不能用 128**：
// 实测（2026-10）该接口对 br=128 的请求几乎必然被 Cloudflare 以 503 拦截，
// 而 br=320 稳定返回完整音频（~13MB）。这正是此前「很大一部分音乐显示试听」
// 的根因——旧实现写死 br=128，等于每次都在用最容易被拦的参数取源，失败后
// 走完整回退链仍拿不到 url，最终被前端呈现为「只有试听片段」。
// 官方文档的默认值也是 999（无损），网页版即用高码率，故稳定可听。
// 不取 740 的原因：它和无损（999）返回的是同一个 FLAC（实测同为 ~1600kbps），
// 白白多一个无效档位。
//
// 音质档位（由渲染层设置下发，handleMusicRequest 按 query.quality 选择）：
//   standard → 320：现状。gdstudio 只作回退，官方 eapi / 酷我的 128k 先行，
//              请求档位保持 320（128 会被 Cloudflare 拦，见上）。
//   high     → 320：与 standard 同请求档位，但 **lanes 顺序反转**——gdstudio
//              排到最前，eapi/酷我的 128k 降为兜底。
//   lossless → 999：上游返回 FLAC（实测 ~1600kbps、50~80MB/首）。
const GDSTUDIO_BR = 320
const GDSTUDIO_BR_LOSSLESS = 999

// gdstudio 5xx 重试：次数与退避间隔。
// 间隔取 300ms —— Cloudflare 的 503 多是瞬时限流窗口，短暂退避即可通过；
// 再长只是白白拖慢「取源中…」。
const GDSTUDIO_RETRY = 1
const GDSTUDIO_RETRY_DELAY_MS = 300

/**
 * gdstudio 单次请求（不含重试）。
 * @returns 成功返回 JSON；4xx / 响应非 JSON 返回 null；5xx **抛出**（交由 gdJson 决定重试）
 */
async function gdJsonOnce(path: string): Promise<Json | null> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 8000)
  try {
    const res = await fetch(`${GDSTUDIO}${path}`, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        Accept: 'application/json, text/plain, */*',
        Referer: 'https://music.gdstudio.xyz/',
      },
      signal: ctrl.signal,
    })
    // 5xx 抛出以便上层重试；4xx 是请求本身的问题（参数/曲库），重试无益
    if (res.status >= 500) throw new Error(`gdstudio HTTP ${res.status}`)
    if (!res.ok) return null
    return (await res.json()) as Json
  } finally {
    clearTimeout(timer)
  }
}

/**
 * gdstudio 请求（对 5xx 做一次短退避重试）。
 *
 * 为什么必须重试：gdstudio 走 Cloudflare，实测会间歇性返回 503（同一请求立刻重发
 * 即成功，实测约 1/9 的概率）。而 gdstudio 是**当前唯一能给出版权受限曲完整音频
 * 的渠道**（同一批歌在网易云官方 eapi / injahow 上只拿得到 ~500KB 试听片段），
 * 它一 503，该候选直链直接落空，整首歌就被推向昂贵的同名重搜回退链，最终常被
 * 前端呈现为「只有试听片段」。重试是把这类偶发失败救回来的最廉价手段。
 *
 * 只对 5xx 重试，**不对超时/网络错误重试**：超时说明上游已经慢，再等一轮只会让
 * 「取源中…」更久，且并不提高成功率。
 */
async function gdJson(path: string): Promise<Json | null> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await gdJsonOnce(path)
    } catch {
      if (attempt >= GDSTUDIO_RETRY) return null
      await new Promise((r) => setTimeout(r, GDSTUDIO_RETRY_DELAY_MS))
    }
  }
}

// gdstudio 取源：官方 eapi 失败后的第一道回退。
//
// 返回 `{ url, br, size }` 而不是裸 url —— 上游响应自带**实际返回音质**与**精确字节数**，
// 二者都必须带出去供体检使用：
//   · br：请求 320 时上游未必真给 320。实测请求 740/999 会如实回落到实际档位
//     （879 / 1567kbps），说明该字段会随曲库实际可用档位变化。若体检仍按写死的 320
//     算期望字节数，一首只有 128kbps 的完整音频 ratio 会落到 0.4 < 0.5，
//     被**误判为试听片段**——正是要修的那类问题。
//   · size：实测 57/57 与真实 Content-Length 完全一致，可免去体检的 HEAD 往返。
// 注：官方文档称 size 单位为 KB，实测返回的是**字节**（如 10637105 对应 10.1MB）。
/** gdstudio 的空结果（非 netease 平台、或上游未给出 url 时使用），避免各处重复字面量 */
const EMPTY_GD = { url: '', br: 0, size: 0 }

async function gdstudioUrl(id: string, br = GDSTUDIO_BR): Promise<{ url: string; br: number; size: number }> {
  const j = await gdJson(`?types=url&id=${encodeURIComponent(id)}&source=netease&br=${br}`)
  if (!j?.url) return EMPTY_GD
  const real = Number(j.br)
  const size = Number(j.size)
  return {
    url: String(j.url),
    // 字段缺失/异常时回落到请求档位，绝不留 0（0 会让体检走「码率未知」的宽松分支）
    br: Number.isFinite(real) && real > 0 ? real : br,
    size: Number.isFinite(size) && size > 0 ? size : 0,
  }
}

// 候选源描述：url 为直链，br 为该直链的**实际码率**（kbps，0 = 未知），
// 供完整性体检按真实码率算期望字节数（避免低码率完整音频被误判为片段）。
// size 为上游已知的精确字节数（可选），有值时体检不再发 HEAD。
type Candidate = { url: string; via: string; br: number; size?: number }

/**
 * 按候选源**自身请求的码率**校验其完整性。
 *
 * 背景（「很大一部分音乐显示试听」的根因）：旧实现给所有候选统一按 128kbps
 * 算期望字节数，而多码率候选实际可能是 64/192/320kbps。对 64kbps 的候选，
 * 期望字节数被高估一倍，完整音频的 ratio 落到阈值以下，被误判为试听片段而弃用。
 * 这里显式绑定每个候选的 br，让判定与码率解耦。
 *
 * 上游已给出精确字节数（gdstudio 的 `size` 字段）时**直接判定、不发 HEAD**：
 * 省掉一次往返（实测 15~115ms/候选，回退路径最多 8 个候选），也规避了「部分 CDN
 * 不响应 HEAD」的不确定性。该字段实测 57/57 与真实 Content-Length 完全一致；
 * 万一上游报错，下载落地后仍有一次基于真实字节数的复检兜底（audioCache.downloadTo）。
 */
async function acceptCandidate(
  c: Candidate,
  durationSec: number,
): Promise<{ url: string; via: string } | null> {
  if (!c.url) return null
  const url = c.url
    .replace(/^http:\/\//, 'https://')
    .replace('://m7c.', '://m7.')
    .replace('://m8c.', '://m8.')
  const preview =
    c.size && c.size > 0
      ? isPreviewSize(c.size, durationSec, c.br)
      : await isPreviewClip(url, durationSec, c.br)
  if (preview) return null
  return { url, via: c.via }
}

/** 在候选列表里按顺序取第一个通过完整性体检的直链；全被拦下则返回 null */
async function firstAcceptable(
  candidates: Candidate[],
  durationSec: number,
): Promise<{ url: string; via: string; rejected: number } | null> {
  let rejected = 0
  for (const c of candidates) {
    const hit = await acceptCandidate(c, durationSec)
    if (hit) return { ...hit, rejected }
    if (c.url) rejected += 1
  }
  return null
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

// ── 酷我（kuwo）兜底取源 ──
//
// 定位：**版权受限曲的垫底渠道**。排在网易云系三条链路（eapi / gdstudio / injahow）之后、
// 同名重搜（netease-alt）之前。中文曲覆盖较好，是当前唯一**不依赖自建服务**的跨平台来源。
//
// 两个公开接口，均无需鉴权：
//   1. search.kuwo.cn/r.s      —— 搜索，返回**单引号伪 JSON**（不是合法 JSON，只能正则取值）
//   2. antiserver.kuwo.cn/anti.s —— 取直链，纯文本返回 url（已是 https，无需升级）
//
// 为什么必须做严格匹配（本 lane 最关键的约束）：
//   实测酷我搜索**极不精确，且永不返回空**——查询不存在的歌名它照样返回一堆无关歌曲
//   （实测搜「zzzqqq不存在的歌名xyzabc」仍返回一个 1.1MB 的真实音频文件）。例如：
//     · 搜「晴天 周杰伦」→ 首条是「晴天 (KTV版伴奏)」/「周杰伦&五月天」/787s（真曲 272s）
//     · 搜「起风了」    → 首条是六首歌的串烧
//     · 搜「稻香 周杰伦」→ 严格同名的全是 10~21s 的片段
//   直接取首条 = **播错歌**，比「取不到源」严重得多。因此这里要求三者同时成立：
//     标题归一化后完全相等 + 歌手有交集 + 时长接近（±max(10s, 5%)）
//   宁可这条 lane 命中率低，也绝不返回一首不相干的歌。
//
// 为什么码率按「未知」处理：实测 anti.s 的 mp3 档返回的是 ~139/161/175/180kbps 不等的真实文件
// （并非固定 128），且 `format=128/320/flac` 一律返回 "res not found" / "refuse request!"，
// 只有 `format=mp3|aac` 有效。故 br 传 0，让 isPreviewSize 走「码率未知」的宽松分支
// （阈值 0.3），避免按错误码率算期望字节数把完整音频误判成片段。
const KUWO_SEARCH = 'http://search.kuwo.cn/r.s'
const KUWO_ANTI = 'http://antiserver.kuwo.cn/anti.s'
const KUWO_TIMEOUT_MS = 8000
const KUWO_RN = 10 // 搜索返回条数：要给「严格匹配」留出足够多的候选去筛
const KUWO_MAX_TRIES = 3 // 匹配后最多实际取几条直链（每条要一次 anti.s + 一次 HEAD）
// 调研记录的固定占位音频字节数（「查无此曲」时返回的同一份文件）。实测本轮未复现，
// 但成本为零，留作保险——它体积正常，骗得过「有 url 就算成功」的粗检。
const KUWO_PLACEHOLDER_SIZE = 181521
// 明显的「非原曲」标记，命中即弃用。只拦「换了个东西」的（伴奏/铃声/教学…），
// 放行 live/现场/演唱会/翻唱 —— 它们是同一首歌的另一种录音，仍由时长+歌手把关。
//
// 刻意不收 `钢琴`/`吉他` 这类「编曲方式」词：它们几乎总是出现在括号里（如「晴天（吉他弹唱）」），
// 而括号内容已被 kuwoNormTitle 剥掉、会因标题不等而自然落选；收进来反而会误杀
// 「吉他手」这类**真实曲名**含该词的歌（该曲将永远用不上本 lane）。
const KUWO_BAD_MARKERS =
  /伴奏|卡拉ok|karaoke|instrumental|纯音乐|铃声|彩铃|片段|串烧|教学|口琴|八音盒|remix|dj版/i

/** 从酷我伪 JSON 片段里取单引号字段值（如 'NAME':'起风了'） */
function kuwoField(chunk: string, field: string): string {
  const m = new RegExp(`'${field}':'([^']*)'`).exec(chunk)
  return m ? m[1] : ''
}

/** 解酷我文本里的 HTML 实体与转义反斜杠（&nbsp; 与 \\u0026 都在实测中出现） */
function kuwoUnescape(s: string): string {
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
function kuwoNormTitle(s: string): string {
  return kuwoUnescape(s)
    .replace(/\([^)]*\)|（[^）]*）|\[[^\]]*\]|【[^】]*】/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, '')
    .toLowerCase()
}

/** 归一化歌手串并拆成集合：酷我用 & 连接、网易云用 / 分隔，统一按多值处理 */
function kuwoArtists(s: string): Set<string> {
  return new Set(
    kuwoUnescape(s)
      .split(/[&/,、;；]|feat\.?|ft\.?/i)
      .map((x) => x.replace(/[^\p{L}\p{N}]+/gu, '').toLowerCase())
      .filter(Boolean),
  )
}

/** 取一条直链（anti.s 返回纯文本 url）；失败返回空串 */
async function kuwoDirectUrl(rid: string, signal: AbortSignal): Promise<string> {
  const res = await fetch(
    `${KUWO_ANTI}?type=convert_url&rid=${encodeURIComponent(rid)}&format=mp3&response=url`,
    { headers: { 'User-Agent': NETBASE_UA }, signal },
  )
  if (!res.ok) return ''
  const text = (await res.text()).trim()
  if (!/^https?:\/\//i.test(text)) return ''
  // /nf/ 路径 = 无此资源（占位）；实测的可用直链形如 .../resource/n2/28/88/xxx.mp3
  if (/\/nf\//i.test(text)) return ''
  return text
}

/**
 * 酷我兜底取源：按「歌名 + 歌手 + 时长」严格匹配后返回一条通过完整性体检的直链。
 *
 * 自行完成 anti.s 取链 + HEAD 体积自检，返回带 `size` 的候选，使 acceptCandidate 免于二次 HEAD。
 * 任何异常一律吞掉返回空候选 —— 这条 lane 必须**失败静默**，绝不能让酷我的一次抖动
 * 影响本来能正常播放的歌。
 */
async function kuwoUrl(
  name: string,
  artist: string,
  durationSec: number,
): Promise<{ url: string; br: number; size: number }> {
  const EMPTY = { url: '', br: 0, size: 0 }
  if (!name) return EMPTY
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), KUWO_TIMEOUT_MS)
  try {
    const res = await fetch(
      `${KUWO_SEARCH}?all=${encodeURIComponent(`${name} ${artist}`.trim())}` +
        `&ft=music&itemset=web_2013&client=kt&pn=0&rn=${KUWO_RN}&rformat=json&encoding=utf8`,
      { headers: { 'User-Agent': NETBASE_UA }, signal: ctrl.signal },
    )
    if (!res.ok) return EMPTY
    const text = await res.text()
    // 伪 JSON：切成「每条记录一段」。
    //
    // 为什么锚点是 'AARTIST' 而不是更直观的 'MUSICRID'：酷我字段顺序实测为
    //   NAME …(约 90 个字段)… AARTIST ALBUM ALBUMID ARTIST ARTISTID … DURATION … MUSICRID …
    // 即 MUSICRID 落在记录的**末尾**，而 ARTIST/DURATION 在它之前。按 'MUSICRID' 切时，
    // 每段从「下一条记录的 MUSICRID」开始，段内只含下一条的 MUSICRID 却带着**上一条**的
    // NAME/ARTIST/DURATION —— kuwoField 取首个匹配，于是每条记录的歌手与时长都读成了
    // 上一条的值（整条记录错位一格）。实测「晴天」那条真实 DURATION=269，旧切法读成 787。
    // 后果：③④ 两重把关被污染。实测最危险的一例是「晴天（周杰伦）」（真实歌手=青崖、
    // 时长=329 的翻唱），旧切法偷到上一条的 ARTIST=周杰伦、DURATION=261 → 三重把关全过
    // → 翻唱被当成原曲返回，这正是「播错歌」。
    // 'AARTIST' 在每条记录里都出现、且紧邻 ARTIST 之前，以它为锚点即可让
    // NAME/ARTIST/DURATION/MUSICRID 全部落在**同一条**记录内。
    const chunks = text.split(/(?='AARTIST':)/).slice(1)
    const wantTitle = kuwoNormTitle(name)
    const wantArtists = kuwoArtists(artist)
    // 时长容差：酷我 DURATION 是整秒，与网易云 dt 相差 1~3s 属正常
    const tol = Math.max(10, Math.round(durationSec * 0.05))

    const matched: Array<{ rid: string; dur: number }> = []
    for (const c of chunks) {
      const rawName = kuwoField(c, 'NAME')
      const rid = kuwoField(c, 'MUSICRID').replace(/^MUSIC_/, '')
      const dur = Number(kuwoField(c, 'DURATION')) || 0
      if (!rid || !dur) continue
      // ① 标题：归一化后必须完全相等（排除串烧、同名片段混入）
      if (kuwoNormTitle(rawName) !== wantTitle) continue
      // ② 非原曲标记：伴奏/铃声/教学等一律弃用
      if (KUWO_BAD_MARKERS.test(kuwoUnescape(rawName))) continue
      // ③ 歌手：有交集即可（酷我常带合唱者，如「周杰伦&五月天」）
      if (wantArtists.size > 0) {
        const got = kuwoArtists(kuwoField(c, 'ARTIST'))
        let inter = false
        for (const a of got)
          if (wantArtists.has(a)) {
            inter = true
            break
          }
        if (!inter) continue
      }
      // ④ 时长：必须接近。时长未知时跳过
      if (durationSec > 0 && Math.abs(dur - durationSec) > tol) continue
      // ⑤ 兜底把关：③④ 都是「信息齐备才生效」的条件校验，若上游既没给歌手、
      // 我们也没拿到时长，则只剩 ①② 生效——此时归一化标题相等极易误配（同名不同曲、
      // 翻唱、DJ 版等）。这种「双失守」状态下直接弃用该候选，宁可漏判不可误判。
      if (wantArtists.size === 0 && durationSec <= 0) continue
      matched.push({ rid, dur })
    }
    if (!matched.length) return EMPTY

    // 时长最接近的优先
    matched.sort((a, b) => Math.abs(a.dur - durationSec) - Math.abs(b.dur - durationSec))

    for (const m of matched.slice(0, KUWO_MAX_TRIES)) {
      let url = ''
      try {
        url = await kuwoDirectUrl(m.rid, ctrl.signal)
      } catch {
        continue
      }
      if (!url) continue
      // 体积自检：占位文件精确命中，或按「码率未知」比例判为片段 → 换下一条
      // 先做解析后地址复检：酷我直链来自上游，防内网地址被塞进来当 HEAD 目标。
      if (!(await assertPublicTarget(url))) continue
      let size = 0
      try {
        const head = await fetch(url, { method: 'HEAD', signal: ctrl.signal })
        if (head.ok) size = Number(head.headers.get('Content-Length') || 0)
      } catch {
        // HEAD 失败不代表不可用（部分 CDN 不响应 HEAD），交给 acceptCandidate 复检
      }
      if (size === KUWO_PLACEHOLDER_SIZE) continue
      if (size > 0 && isPreviewSize(size, durationSec, 0)) continue
      return { url, br: 0, size }
    }
    return EMPTY
  } catch {
    // 超时/网络异常/解析异常：静默降级
    return EMPTY
  } finally {
    clearTimeout(timer)
  }
}

// 同名重搜的取源并发参数（见 altSearchIds / url 分支第二轮的说明）。
const ALT_CANDIDATE_LIMIT = 8 // 从同名搜索结果里最多取几个候选 id
const ALT_URL_CONCURRENCY = 3 // 每批同时向上游要几个直链（压制请求突发）

/**
 * 用「歌名 + 歌手」在网易云重搜同曲目的其他上传版本，返回候选 id 列表。
 *
 * 背景：gdstudio 上游现已只支持 netease/joox 搜索，且 joox 搜得到却取不到直链
 * （types=url 返回空 url），原「酷我以歌搜歌」跨源方案彻底失效；改为主源受限时
 * 重搜网易云的其他资源——翻唱、重传、现场版常不受同一份版权限制。
 *
 * 这是**当前唯一真正有效的回退**：实测（2026-10）腾讯/酷狗自研直链对这批版权受限曲
 * 16/16 全部失败，最终供源的仍是本路径（via=netease-alt）。因此它的耗时直接决定
 * 「取源很久」的体感。
 *
 * 只返回 id 不返回直链：直链获取由调用方**分批 + 边取边验**进行（见 url 分支），
 * 避免「先把 8 条直链全取完再体检」——体检端只需第一条可用的，多取的每条都要
 * 白等约 1.3s 上游耗时（这正是旧实现 5-10 秒的主要来源）。
 */
async function altSearchIds(name: string, artist: string, excludeId: string): Promise<string[]> {
  const keyword = `${name} ${artist}`.trim() || name
  const list = await gdJson(
    `?types=search&source=netease&name=${encodeURIComponent(keyword)}&count=20&pages=1&br=${GDSTUDIO_BR}`,
  )
  if (!Array.isArray(list)) return []

  const ids: string[] = []
  for (const it of (list as Json[]).slice(0, ALT_CANDIDATE_LIMIT)) {
    const nid = it?.url_id ?? it?.id
    if (nid == null || (typeof nid !== 'string' && typeof nid !== 'number')) continue
    // 排除当前这首：它已被判定为只给试听片段，再取一次是重复劳动
    if (String(nid) === excludeId) continue
    ids.push(String(nid))
  }
  return ids
}

// ── 音源完整性体检 ──
// 背景：多个源在受限曲目上会返回「试听片段」而非完整歌曲（实测网易云 eapi 的
// jd-musicrep-ts 路径统一给 ~480~720KB，播放十几秒即断）。PLAN.md 阶段 1.0 要求
// 取源时校验完整性并自动重试下一个源。
//
// 判定方式：用「字节数 ÷ 期望字节数」的比值，而非固定字节阈值。
//
// 关键：期望字节数必须按候选源的**实际请求码率**算，而不是恒按 128kbps 标称值。
// 旧实现把 16000 写死，导致对 br=64 的候选期望字节数被高估一倍，完整音频的
// ratio 落到阈值以下被误判为片段。按各候选自身码率算期望值后，判定不再随码率漂移。
const BYTES_PER_SEC_PER_KBPS = 125 // 1 kbps ≈ 125 字节/秒

/**
 * 按字节数判定是否为试听片段。供主进程 audio:resolve 在下载落地后复检，
 * 与取源环节的 isPreviewClip 共用同一判定，避免两处标准漂移。
 *
 * 设计原则：**宁可漏判，绝不误判**。
 * 漏判的代价只是「试听片段当完整音频播了十几秒后自然结束」，用户重播即可；
 * 误判的代价是「完整音频被判为只有试听」，直接剥夺了本来可播的歌——后者严重得多。
 * 因此凡是无法可靠标定的情况（时长缺失、码率未知且体积不算异常小），一律放行。
 *
 * @param len 实际字节数
 * @param durationSec 歌曲时长（秒）
 * @param brKbps 候选源的实际码率（kbps）；未知时传 0
 * @returns true = 片段（应弃用）
 */
export function isPreviewSize(len: number, durationSec: number, brKbps = 0): boolean {
  if (len <= 0) return false
  // 时长未知（0）时无法做比例标定，一律放行。
  // 绝不能用固定体积阈值兜底：低码率/冷门曲的完整音频本就可能只有几百 KB，
  // 硬拦会把它们全部误杀（这正是此前「大部分歌显示试听」的直接原因）。
  if (!durationSec || durationSec <= 0) return false
  // 码率未知：按 128kbps 标称值算 ratio。
  // 阈值取 0.3——码率未知时比例本身不可靠，只拦「远低于标称」的极端情况
  // （即字节数不足标称期望的三成，几乎必然是片段），其余一律放行。
  const br = brKbps > 0 ? brKbps : 128
  const expected = durationSec * br * BYTES_PER_SEC_PER_KBPS
  // 有真实码率时判定更可靠，可适当收紧；码率未知时保持最宽松。
  const threshold = brKbps > 0 ? 0.5 : 0.3
  return len / expected < threshold
}

// ratio 低于阈值即判定为试听片段。
// 返回 true = 片段，应弃用并尝试下一个候选源。
async function isPreviewClip(url: string, durationSec: number, brKbps = 0): Promise<boolean> {
  // 时长未知时无从判定，直接放行（与 isPreviewSize 的保守策略一致）。
  if (!durationSec || durationSec <= 0) return false
  // 直链由上游返回，但仍要防「上游被投毒 / 中继被劫持」把内网地址塞进来：
  // 发起 HEAD 前对解析后的地址复检，内网目标一律视为不可用（返回 true = 弃用）。
  // 放在时长判定之后，避免为「本就无需体检」的候选多付一次 DNS 解析。
  if (!(await assertPublicTarget(url))) return true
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
  return isPreviewSize(len, durationSec, brKbps)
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

/**
 * 网易云 eapi 通用 POST（签名 + 加密 + 超时）。
 *
 * 抽出来是给「歌词 v1」「相似歌曲」这类 meting 没有封装的端点共用：签名算法写错的表现
 * 是 **200 + 空数据**，很容易被误当成「上游没这首的数据」，复制两份只会让排查翻倍。
 */
async function eapiPost(path: string, body: Record<string, unknown>): Promise<unknown> {
  const bodyStr = JSON.stringify(body)
  const sign = createHash('md5').update(`nobody${path}use${bodyStr}md5forencrypt`).digest('hex')
  const payload = `${path}-36cd479b6b5-${bodyStr}-36cd479b6b5-${sign}`
  const key = Buffer.from('e82ckenh8dichen8', 'utf8')
  const padded = aesjs.padding.pkcs7.pad(Buffer.from(payload, 'utf8'))
  const ecb = new aesjs.ModeOfOperation.ecb(key)
  const params = Buffer.from(ecb.encrypt(padded)).toString('hex').toUpperCase()

  const res = await fetch(`https://music.163.com${path.replace('/api/', '/eapi/')}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': NETBASE_UA,
      Referer: 'https://music.163.com',
    },
    body: new URLSearchParams({ params }).toString(),
    signal: AbortSignal.timeout(METING_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`eapi ${res.status}`)
  return res.json()
}

/** 相似歌曲接口的原始条目（字段是旧版 API 形态，时长单位毫秒） */
interface SimiSong {
  id?: number | string
  name?: string
  artists?: Array<{ name?: string }>
  album?: { picUrl?: string }
  duration?: number
}

/**
 * 取「相似歌曲」——日推里负责「相似曲风但不同歌手」的召回通道。
 *
 * 实测（2026-10）：该端点**每个种子固定返回 5 首**，`limit` 传 10/30/50 都一样，
 * 所以调用方必须用多个种子（本应用取 4 首）来凑候选池，不能指望单次拿满。
 * 返回条目是别的歌手为主，正是「不要只推听过的歌手」所需要的。
 *
 * 返回结构对齐 search 分支（`duration` 换算成秒、`artist` 为字符串数组），
 * 这样前端 `musicApi` 的映射逻辑与搜索结果完全一致。
 */
async function fetchSimilarSongs(id: string): Promise<Array<Record<string, unknown>>> {
  const o = (await eapiPost('/api/v1/discovery/simiSong', {
    songid: id,
    limit: 50,
  })) as { songs?: SimiSong[] } | null
  const list = Array.isArray(o?.songs) ? o.songs : []
  return list
    .filter((s) => s && s.id !== undefined && s.name)
    .map((s) => ({
      id: s.id,
      name: s.name || '',
      artist: (s.artists || []).map((a) => a.name).filter(Boolean),
      duration: s.duration && s.duration > 0 ? Math.round(s.duration / 1000) : 0,
      cover: s.album?.picUrl ? s.album.picUrl.replace(/^http:\/\//, 'https://') : '',
      source: 'netease',
    }))
}

/**
 * 取网易云**行级**歌词（v1 端点）。
 *
 * 为什么单独走 `/api/song/lyric/v1`：它的行级 lrc / tlyric 比 meting 固定使用的旧接口
 * `/api/song/lyric` 更完整（实测同一首歌 7229 vs 5734 字符），故优先用它。
 *
 * 这里曾经用来取「逐字歌词 yrc」，该能力已按需求移除：本应用统一采用行级歌词，
 * 行内进度由整行渐变扫光表达，故请求不再带 yv/ytv/yrv（逐字/逐字译文/逐字罗马音），
 * 返回值也不再带 yrc/ytlrc 字段。
 *
 * @returns lrc/tlyric 原文；上游为空时返回空串（不是错误），由前端回退「暂无歌词」
 */
async function fetchLyricV1(id: string): Promise<{ lrc: string; tlyric: string }> {
  const empty = { lrc: '', tlyric: '' }
  try {
    const o = (await eapiPost('/api/song/lyric/v1', {
      id,
      cp: false,
      // -1 表示「取该类型歌词」，与官方客户端一致
      tv: -1,
      lv: -1,
      rv: -1,
      kv: -1,
    })) as Record<string, { lyric?: string } | undefined> | null
    return {
      lrc: o?.lrc?.lyric || '',
      tlyric: o?.tlyric?.lyric || '',
    }
  } catch {
    // 网络/超时/解析失败都视为「没有歌词」，由前端回退 meting 旧接口，再回退「暂无歌词」
    return empty
  }
}

export async function handleMusicRequest(query: URLSearchParams): Promise<Response> {
  const server = query.get('server') || 'netease'
  const type = query.get('type') || 'search'
  const id = (query.get('id') || '').trim()
  const name = (query.get('name') || '').trim()
  const artist = (query.get('artist') || '').trim()

  if (!SERVERS.includes(server)) return json({ error: 'invalid server' }, 400)
  if (!TYPES.includes(type)) return json({ error: 'invalid type' }, 400)
  // 只有 toplist 不需要 id
  const needsId = type !== 'toplist'
  if (!id && needsId) return json({ error: 'missing id' }, 400)
  // 自研/高成本端点一律校验 token：它们绕过 meting、直连上游，最容易被当成公开代理
  if (type === 'url' || type === 'lrc' || type === 'simi') {
    if (query.get('token') !== MUSIC_TOKEN) return json({ error: 'unauthorized' }, 401)
  }

  // 排行榜目录：无需 id，直接返回内置榜单清单
  if (type === 'toplist') {
    return json(TOPLISTS)
  }

  // 相似歌曲：日推「相似曲风但不同歌手」的唯一正牌信号，不走 meting（它没有封装该端点）
  if (type === 'simi') {
    try {
      return json(await fetchSimilarSongs(id))
    } catch (e) {
      return json({ error: 'upstream error', detail: String(e) }, 502)
    }
  }

  // 取源结果短缓存：命中直接返回（跳过整条上游链路）。
  // cacheKey 必须纳入 duration：时长决定 isPreviewClip 的判定（完整曲/试听片段），
  // 仅按 server:id:name:artist 归键会让不同时长请求命中同一缓存而互相污染。
  // 也必须纳入 quality：同一首歌在不同音质档下是**不同的音频文件**，
  // 不分键会让「切到无损」永远命中之前缓存的 128k 直链，档位形同虚设。
  const quality = query.get('quality') || 'standard'
  const cacheKey = `${server}:${id}:${quality}:${name}:${artist}:${query.get('duration') || '0'}`
  if (type === 'url') {
    const cached = cacheGet(cacheKey)
    // 命中也要带上 via：音源体检/日志依赖它，缺了会让命中缓存的曲目丢失来源信息
    if (cached !== undefined) return json({ url: cached.url, via: cached.via })
  }

  const meting = new Meting(server)
  patchNetease(meting)
  meting.format(true)

  // url 分支不使用 raw（它在分支内自行并发取源），其余类型都会在 switch 里被赋值。
  let raw = ''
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
        // 取源的所有候选（meting.url + 各级回退）在下方 type==='url' 分支里**并发**发起，
        // 这里不再串行等待 meting.url：它会被并入同一个 Promise.all，避免耗时叠加。
        break
      case 'lrc': {
        // 网易云：优先走 v1 端点（行级 lrc / tlyric 更完整）。tencent/kugou 仍走 meting。
        if (server === 'netease') {
          const y = await fetchLyricV1(id)
          if (y.lrc || y.tlyric) {
            return json({ lyric: y.lrc || '', tlyric: y.tlyric || '' })
          }
          // v1 全空（极少数）：落到下面的 meting 旧接口兜底
        }
        raw = await withTimeout(meting.lyric(id))
        break
      }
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

  // type==='url' 分支自带并发取源与解析，不依赖这里的 raw；
  // 其余类型（search/song/…）仍从 raw 解析出 data。
  let data: Record<string, unknown> | null = null
  if (type !== 'url') {
    try {
      data = JSON.parse(raw) as Record<string, unknown>
    } catch {
      data = null
    }
  }

  if (type === 'url') {
    // 取源耗时优化（「取源 5-10 秒」的根因）：旧实现把「meting.url + 各级回退」
    // 全部**串行** await，每级失败/超时线性叠加（15s + 8s + 10s + 重搜 5×8s）。
    // 现改为：各候选直链**同时发起**、再按质量顺序逐个按需等待并体检，首个通过即返回。
    // 并发只影响「拿直链」这一步，体检仍严格串行——既压缩总耗时，也不改变择优语义。
    let durationSec = Number(query.get('duration') || 0)
    const eapiPromise = withTimeout(meting.url(id, 128)).catch(() => 'null')
    // 各回退源与 meting.url 同时发起：谁先回来都不影响最终排序。
    // catch 兜底：自研直链（尤其 kugou 的 _kugou）内部未对网络异常做捕获，
    // 一次 fetch 抖动就会让整个取源 reject、被上层当成硬失败。这里降级为空候选，
    // 交给后续渠道兜底，而不是让整首歌直接失败。
    const selfUrlPromise = (
      server === 'tencent'
        ? tencentUrl(id)
        : server === 'kugou'
          ? kugouUrl(id)
          : Promise.resolve('')
    ).catch(() => '')
    // gdstudio 请求档位由音质设置决定（见 GDSTUDIO_BR 注释）：
    // standard/high 都是 320（128 会被 Cloudflare 拦），lossless 要 FLAC（999）
    const gdBr = quality === 'lossless' ? GDSTUDIO_BR_LOSSLESS : GDSTUDIO_BR
    const gdPromise = server === 'netease' ? gdstudioUrl(id, gdBr) : Promise.resolve(EMPTY_GD)
    const injahowPromise = server === 'netease' ? injahowUrl(id) : Promise.resolve('')

    // duration 缺失时补取（体检必需）：与候选直链**同时**发起，避免串行叠加
    const durationPromise = durationSec
      ? Promise.resolve(durationSec)
      : withTimeout(meting.song(id))
          .then((raw) => {
            const d = Number((JSON.parse(raw) as Record<string, unknown>)?.duration || 0)
            return Number.isFinite(d) && d > 0 ? d : 0
          })
          .catch(() => 0)
    if (!durationSec) durationSec = await durationPromise

    // 候选源按「质量优先」顺序**按需等待**并逐个体检，命中即返回。
    //
    // 为什么不能先 Promise.all 再体检（旧实现，是「取源要等好几秒」的主要来源）：
    // Promise.all 必须等最慢的候选返回才继续，而各渠道耗时差一个数量级 ——
    // 实测 eapi ≈ 0.3s、injahow ≈ 0.3s，gdstudio ≈ 1.3~3s。于是「eapi 早就拿到
    // 完整音频」的曲目也要白等 gdstudio 两三秒。改为轮到谁才 await 谁之后，
    // 体检顺序与优先级完全不变（谁先通过谁被采用），只是不再为空等的渠道付时间；
    // 被跳过的渠道其请求本就已发出，不会造成额外上游负担。
    //
    // 每条候选都携带自身**实际码率**：eapi/自研直链按 128，gdstudio 系取上游响应的
    // 实际返回音质 —— 码率必须如实反映，否则体检会按错误期望字节数误判
    // （见 isPreviewSize 注释）。gdstudio 还额外带上精确字节数，免去体检的 HEAD 往返。
    // gdstudio / injahow 都是网易云系中继，只对 netease 的歌曲 id 有效；
    // 对 tencent/kugou 的 mid/hash 只会白白多两次无效上游请求，故仅网易云开启
    // （非 netease 时对应 promise 已解析为空候选，下面的空值判断会跳过）。
    // 酷我兜底：与其它候选**同时**发起，但排在 lanes 末尾，只有在前面几条全落空后
    // 才会被 await —— 那时它早已就绪，等于零额外等待。
    // 必须在 durationSec 确定之后再发起：严格匹配需要时长（见 kuwoUrl 的 ④）。
    // catch 兜底：酷我是第三方公开接口，任何抖动都不允许影响本可正常播放的歌。
    const kuwoPromise = kuwoUrl(name, artist, durationSec).catch(() => EMPTY_GD)

    const lanes: Array<{ promise: Promise<Omit<Candidate, 'via'>>; via: string }> = [
      // 平台自研直链优先：tencent 走 vkey，kugou 走 tracker
      { promise: selfUrlPromise.then((url) => ({ url, br: 128 })), via: `${server}-self` },
      {
        // meting 取回的直链：netease 是官方 eapi，tencent/kugou 是各自平台接口。
        // 标签必须带上 server —— 旧实现一律写死 'netease-eapi'，于是「QQ 源取源失败」
        // 在日志/诊断里会显示成「网易云 eapi 失败」，把排查引向完全错误的方向
        // （实测踩过：误判成网易云风控，实际是腾讯侧取不到 vkey）。
        promise: eapiPromise.then((raw) => {
          try {
            return { url: String((JSON.parse(raw) as Record<string, unknown>)?.url || ''), br: 128 }
          } catch {
            return { url: '', br: 128 }
          }
        }),
        via: `${server}-meting`,
      },
      { promise: gdPromise, via: 'gdstudio' },
      { promise: injahowPromise.then((url) => ({ url, br: 128 })), via: 'injahow' },
      // 酷我：跨平台兜底（按歌名+歌手搜索，与 server 无关），严格匹配通过才会命中。
      // 排在 netease-alt 之前 —— 它匹配的是**原曲**（标题/歌手/时长三重把关），
      // 而 netease-alt 拿到的是同名异传（翻唱/重传/现场），原曲优先。
      { promise: kuwoPromise, via: 'kuwo' },
    ]

    // 音质档位重排：high / lossless 时把 gdstudio 提到**最前**。
    // 它是链上唯一能给 320k/无损的通道；官方 eapi 与酷我的 128k 降为兜底——
    // 「顺序语义」从先到先得变成音质优先，这正是音质档位存在的意义。
    // gdstudio 失败（503/无源）时后面的 128k 候选照常兜底，不会比标准档更差。
    if (quality !== 'standard' && server === 'netease') {
      const idx = lanes.findIndex((l) => l.via === 'gdstudio')
      if (idx > 0) lanes.unshift(...lanes.splice(idx, 1))
    }

    // 第一轮：用已到手的候选体检。命中即返回——绝大多数正常曲目到此结束，
    // 完全不必再触发昂贵的「同名重搜」。
    let fast: { url: string; via: string } | null = null
    let previewRejected = 0
    for (const lane of lanes) {
      const c = await lane.promise
      if (!c.url) continue
      const hit = await acceptCandidate({ ...c, via: lane.via }, durationSec)
      if (hit) {
        fast = hit
        break
      }
      // 取到了直链但没通过体检 —— 记下来，供下面区分「只有试听片段」与「完全无源」
      previewRejected += 1
    }
    if (fast) {
      cacheSet(cacheKey, fast.url, fast.via)
      // 带上 rejected：命中的渠道之前被体检拦下了几条候选。它让「取源为什么慢」
      // 可归因——rejected=0 表示第一条候选就直接通过，rejected=2 表示前两条
      // 都是试听片段、白等了它们各自的上游耗时，才轮到这条可用。
      return json({ url: fast.url, via: fast.via, rejected: previewRejected })
    }

    // 第二轮：第一轮全被拦下（多为版权受限只给试听片段）才做同名重搜。
    //
    // 关键：**边取边验**，每取到一小批候选直链就立刻体检，任一通过即返回。
    // 为什么不「先取齐所有候选直链再统一体检」：体检端只需要第一条可用的直链，
    // 多取的每一条都要白等约 1.3s 上游耗时；而候选里排在前面的大多不可用
    // （这正是要回退的原因），「取齐再验」等于把 8 条 × 1.3s 全付掉。
    // 分批（3 条/批）还有一个副作用上的好处：并发峰值压在 3，不容易触发
    // gdstudio 的 Cloudflare 限流（503）。
    if (name) {
      const altIds = await altSearchIds(name, artist, id)
      for (let i = 0; i < altIds.length; i += ALT_URL_CONCURRENCY) {
        const batch = altIds.slice(i, i + ALT_URL_CONCURRENCY)
        // catch 兜底：任一候选异常不应拖垮整条回退链，只当它是空候选
        const got = await Promise.all(
          batch.map((nid) => gdstudioUrl(nid, gdBr).catch(() => EMPTY_GD)),
        )
        // 码率与字节数都带上游响应值（见 gdstudioUrl 说明），体检因此不必发 HEAD
        const alts: Candidate[] = got
          .filter((g) => g.url)
          .map((g) => ({ ...g, via: 'netease-alt' }))
        const altHit = await firstAcceptable(alts, durationSec)
        if (altHit) {
          cacheSet(cacheKey, altHit.url, altHit.via)
          return json({ url: altHit.url, via: altHit.via, rejected: previewRejected })
        }
      }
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
