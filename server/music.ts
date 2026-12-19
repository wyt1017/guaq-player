// 音乐 API 服务端：基于 @meting/core 走网易云 eapi 加密接口（Android 客户端 UA），
// 可在 Node 侧正常搜索 / 取音源 / 取歌词，绕过老接口的跨域与海外 IP 封锁。
//
// 取源采用多级回退：官方 eapi → gdstudio 中继 → injahow 中继 → 网易云同名重搜
// （同名重搜内部再分两步：候选先走官方 eapi，全部试听/空源才走 gdstudio；首轮
// gdstudio 5xx 时，延迟 2s 用当前 id 再试一次，并与同名重搜并行赛跑）。
// 各级都失败时返回空 url，由前端决定跳过或提示。

import Meting from '@meting/core'
import aesjs from 'aes-js'
import { createHash } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { fetchKugouStyleSongs } from './kugou'
import type { KugouSongItem } from './kugou'
import { artistSet, isNonVocalVersion, normTitle } from './textMatch'
import { resolveByMetaSources } from './sources/registry'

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
  // 酷狗「今日风格日推」：日推的曲风填充池（见 ./kugou.ts 顶部说明）
  'kgStyle',
  // 网易「个性化推荐」（匿名可用）：推荐歌单（带 tags）+ 推荐新音乐，扩充日推候选池
  'personalized',
  // 网易「歌手热门单曲」（匿名可用）：带 popularity/fee，画像 top 歌手的候选 + 热度打分
  'artistSongs',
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
// 实测（2026-11-29）单次重试仍不够：热歌榜抽样里同一首 id 第一次 503、隔几秒
// 单独请求就 3.7s 成功，说明 503 窗口比 300ms 长。改为最多 3 次、退避逐次翻倍
// （500ms → 1000ms）；只有 5xx 才走这里，正常曲目仍是一次请求。
const GDSTUDIO_RETRY = 2
const GDSTUDIO_RETRY_DELAY_MS = 500

// ── 备用实例 / 熔断（方案 C） ──
// 真实故障形态（2026-12-18~19 实测）：gdstudio 整站 521 / 连接超时持续数小时，
// 旧的「每次请求都重试 2 次」会在每首受限曲上白等 6~8s，且同名重搜里的每个候选
// 又会各自再打一轮。所以：
//   · 可用环境变量 GUAQ_GDSTUDIO_URLS 配置多个「GDStudio 同协议」实例（逗号分隔，
//     例：https://music-api.gdstudio.xyz/api.php,http://127.0.0.1:3000/api.php），
//     按顺序故障转移；不配则只用官方实例；
//   · 某个实例遇到 5xx / 超时 / 非 JSON（Cloudflare 错误页）即标记「不可用 60s」，
//     冷却期内直接跳过（不发请求），避免故障期每首歌都付一遍重试时间。
// 只对 5xx 做短重试（见下），4xx 属于请求本身的问题，不重试也不熔断。
function gdstudioBases(): string[] {
  const env = (process.env.GUAQ_GDSTUDIO_URLS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  return env.length ? env : [GDSTUDIO]
}
const GD_COOLDOWN_MS = 60_000
/** 实例不可用截止时间戳（ms）；无记录 = 健康 */
const gdDownUntil = new Map<string, number>()

/**
 * gdstudio 单次请求（不含重试）。
 * @returns 成功返回 JSON；4xx 返回 null（请求本身的问题，不重试）；5xx / 超时 / 非 JSON **抛出**
 */
async function gdJsonOnce(base: string, path: string): Promise<Json | null> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 8000)
  try {
    const res = await fetch(`${base}${path}`, {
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
    // Cloudflare 错误页有时以 200 + HTML 返回：res.json() 抛出，由 gdJson 判定为实例不可用
    return (await res.json()) as Json
  } finally {
    clearTimeout(timer)
  }
}

/**
 * gdstudio 请求：按配置的实例顺序故障转移，对 5xx 做短退避重试并带实例级熔断。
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
  for (const base of gdstudioBases()) {
    if (Date.now() < (gdDownUntil.get(base) ?? 0)) continue
    let down = false
    for (let attempt = 0; ; attempt++) {
      try {
        const j = await gdJsonOnce(base, path)
        if (j) {
          gdDownUntil.delete(base)
          return j
        }
        break // 4xx：本曲在该实例无源，不重试、也不熔断
      } catch (e) {
        const msg = String(e)
        // 只有 5xx 值得重试。此前这里 catch 了所有异常，于是**超时**（AbortError）
        // 也被当成 5xx 退了 3 次 —— 8s×3 白等 24 秒，而注释写着「不对超时重试」。
        // 5xx 由 gdJsonOnce 抛 `gdstudio HTTP 5xx`，按这条唯一特征区分。
        if (!/gdstudio HTTP 5\d\d/.test(msg)) {
          down = true
          break
        }
        if (attempt >= GDSTUDIO_RETRY) {
          down = true
          break
        }
        await new Promise((r) => setTimeout(r, GDSTUDIO_RETRY_DELAY_MS * (attempt + 1)))
      }
    }
    // 该实例故障：冷却期内跳过，换下一个实例
    if (down) gdDownUntil.set(base, Date.now() + GD_COOLDOWN_MS)
  }
  return null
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

async function gdstudioUrl(
  id: string,
  br = GDSTUDIO_BR,
): Promise<{ url: string; br: number; size: number }> {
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

// ── 网易云补充中继（方案 C） ──
// gdstudio 单点故障期间（2026-12-19 实测整站超时/521）需要不依赖它的补充通道：
//   1. 自定义中继：GUAQ_NETEASE_RELAYS = 逗号分隔的 URL 模板，支持 {id} / {br} 占位符，
//      响应可以是 JSON（url / data.url / data[0].url / items[].url）或纯文本直链，
//      用于接入自建解灰服务（UnblockNeteaseMusic 风格网关）或第三方镜像；
//   2. CHKSZ：配置 GUAQ_CHKSZ_KEY 后启用 api.chksz.com（实测无 key 返回 401，需自行免费申请）；
//   3. OIAPI：免密钥公共源，实测对免费曲返回直链、对版权受限曲返回 url=null，失败静默。
// 全部并发竞速、失败静默；命中后仍走统一的 acceptCandidate 体检（含 SSRF 复检）。
// 注：公共中继是非官方接口，随时可能失效；失效时只是这一条 lane 落空，不影响主链。
type RelayHit = { url: string; br: number; size?: number; via: string }

const RELAY_TIMEOUT_MS = 6000

/** 从任意 JSON 形状里找第一个 http(s) 直链（各家中继返回结构不统一：url / data.url / data[0].url / items[].url） */
function relayUrlFromJson(j: unknown): string {
  if (!j || typeof j !== 'object') return ''
  const o = j as Record<string, unknown>
  const asUrl = (v: unknown) =>
    typeof v === 'string' && /^https?:\/\//.test(v.trim()) ? v.trim() : ''
  const direct = asUrl(o.url) || asUrl(o.link)
  if (direct) return direct
  for (const key of ['data', 'items']) {
    const v = o[key]
    if (typeof v === 'string') {
      const u = asUrl(v)
      if (u) return u
      continue
    }
    if (Array.isArray(v)) {
      for (const it of v) {
        const u = relayUrlFromJson(it)
        if (u) return u
      }
    } else if (v && typeof v === 'object') {
      const u = relayUrlFromJson(v)
      if (u) return u
    }
  }
  return ''
}

/** 中继响应文本 → 直链（JSON 或纯文本 / 内嵌 URL 的文本；401/500 等错误体里没有直链时返回空串） */
function parseRelayResponse(text: string): string {
  const s = text.trim()
  if (!s) return ''
  if (/^https?:\/\//.test(s)) return s
  try {
    return relayUrlFromJson(JSON.parse(s))
  } catch {
    const m = s.match(/https?:\/\/[^\s"'<>]+/)
    return m ? m[0] : ''
  }
}

async function fetchRelayUrl(url: string, headers: Record<string, string> = {}): Promise<string> {
  try {
    const res = await fetch(url, {
      headers: { Accept: 'application/json, text/plain, */*', ...headers },
      signal: AbortSignal.timeout(RELAY_TIMEOUT_MS),
    })
    if (!res.ok) return ''
    return parseRelayResponse(await res.text())
  } catch {
    return ''
  }
}

async function resolveExtraNeteaseRelay(id: string, quality: string): Promise<RelayHit | null> {
  const tasks: Array<Promise<RelayHit | null>> = []

  // 1) 自定义中继模板（自建解灰服务 / 镜像）
  for (const tpl of (process.env.GUAQ_NETEASE_RELAYS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)) {
    const targetBr = quality === 'lossless' ? GDSTUDIO_BR_LOSSLESS : GDSTUDIO_BR
    const url = tpl.replace(/\{id\}/g, encodeURIComponent(id)).replace(/\{br\}/g, String(targetBr))
    tasks.push(fetchRelayUrl(url).then((u) => (u ? { url: u, br: 0, via: 'relay' } : null)))
  }

  // 2) CHKSZ（可选，需要自己的 apikey）
  const chkszKey = (process.env.GUAQ_CHKSZ_KEY || '').trim()
  if (chkszKey) {
    const level = quality === 'lossless' ? 'lossless' : quality === 'high' ? 'exhigh' : 'standard'
    const url = `https://api.chksz.com/api/163_music?id=${encodeURIComponent(id)}&level=${level}&apikey=${encodeURIComponent(chkszKey)}`
    tasks.push(
      fetchRelayUrl(url).then((u) =>
        u
          ? {
              url: u,
              br: level === 'lossless' ? 999 : level === 'exhigh' ? 320 : 128,
              via: 'chksz',
            }
          : null,
      ),
    )
  }

  // 3) OIAPI（免密钥公共源，低优先级补充）
  tasks.push(
    fetchRelayUrl(`https://oiapi.net/api/Music_163?id=${encodeURIComponent(id)}`).then((u) =>
      u ? { url: u, br: 0, via: 'oiapi' } : null,
    ),
  )

  if (!tasks.length) return null
  // 并发竞速：谁先给出非空直链就用谁；全部落空返回 null
  return await new Promise((resolve) => {
    let left = tasks.length
    let done = false
    for (const t of tasks) {
      void t.then((hit) => {
        left -= 1
        if (!done && hit) {
          done = true
          resolve(hit)
          return
        }
        if (left === 0 && !done) {
          done = true
          resolve(null)
        }
      })
    }
  })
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
/** 直链统一成 https 并修正常见镜像域名；体检与「命中哪个版本」的比对都用它 */
function normalizeCandidateUrl(url: string): string {
  return url
    .replace(/^http:\/\//, 'https://')
    .replace('://m7c.', '://m7.')
    .replace('://m8c.', '://m8.')
}

/**
 * 取上游返回的 br 字段作为候选码率（kbps），缺失/异常时回落到 fallback。
 *
 * meting 的 netease urlDecode 已把 `data[0].br`（bps）折算成 kbps，故此处不再除 1000。
 * 为什么不写死 fallback：候选码率直接决定体检的期望字节数（见 isPreviewSize），
 * 写死一个与实际不符的值，会把完整音频误判成试听片段。
 */
function brKbpsOf(raw: unknown, fallback: number): number {
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.round(n) : fallback
}

async function acceptCandidate(
  c: Candidate,
  durationSec: number,
): Promise<{ url: string; via: string } | null> {
  if (!c.url) return null
  const url = normalizeCandidateUrl(c.url)
  // SSRF 复检必须在这里无条件先做，且只在这一处做（isPreviewClip 不再重复）：
  // 直链来自上游 / 中继，可能被投毒或劫持成内网地址。它必须**先于**下面的两道体检分支：
  //   · 上游自带 size 时走「不发 HEAD」的快速通道；
  //   · 时长为 0 时 isPreviewSize 直接放行（无法标定比例）。
  // 这两条路都不会经过 isPreviewClip —— 旧实现把复检放在那里，等于形同虚设，
  // 候选会被原样交给主进程 net.fetch 任意地址（含内网 / 云元数据）。
  // 放在唯一入口上，后续再新增候选来源也不会漏。
  if (!(await assertPublicTarget(url))) return null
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

/**
 * 星海音乐源 API（免密钥公共源，2026-12-19 实测）：
 *   GET https://yy.kxwa.top/lx/api/?source=netease&songmid=<id>&quality=<128k|320k|flac>
 *   返回 `{ code: 200, url: 'http://m7xx.music.126.net/....mp3|.flac?vuutv=...' }`，
 *   失败为 `{ code: 502, msg: '统一上游请求失败…' }`（如网易云本身无版权的灰歌）。
 *
 * 为什么要加这条 lane：gdstudio 单点故障（2026-12-19 实测整站 503/超时）期间，
 * eapi / injahow / oiapi 对 VIP 曲只给 ~0.46MB 试听片段（会被体检拦下），
 * 实测这条能拿到完整音频：10/10 首 fee=1 曲目 128k 3~5MB、320k 9.8MB、FLAC 27.7MB
 * （fLaC 头已核验），取链 0.2~0.7s；连官方只给试听的「我好想你(苏打绿版)」也能给全曲。
 *
 * 不依赖 token：虽然音源脚本会先取 token.php 再带 X-Token，实测裸 GET 同样返回 200。
 * 只对网易云 id 有效；quality 参数名与该接口的取值直接对应（不是 {br} 数值）。
 * 返回结构里没有响应级 br，码率按请求档位上报——如果曲库实际只给低一档，
 * 体检（isPreviewSize）会按 0.5 阈值把它拦下，再落回后面的 128k 候选，不会误播。
 */
async function xinghaiUrl(id: string, quality = 'standard'): Promise<{ url: string; br: number }> {
  const q = quality === 'lossless' ? 'flac' : quality === 'high' ? '320k' : '128k'
  const br = q === 'flac' ? GDSTUDIO_BR_LOSSLESS : q === '320k' ? GDSTUDIO_BR : 128
  const miss = { url: '', br: 0 }
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), RELAY_TIMEOUT_MS)
  try {
    const res = await fetch(
      `https://yy.kxwa.top/lx/api/?source=netease&songmid=${encodeURIComponent(id)}&quality=${q}`,
      {
        headers: { 'User-Agent': 'lx-music', Accept: 'application/json' },
        signal: ctrl.signal,
      },
    )
    if (!res.ok) return miss
    const j = (await res.json()) as { code?: number; url?: string }
    if (Number(j?.code) !== 200 || !j?.url) return miss
    return { url: String(j.url), br }
  } catch {
    return miss
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 网易云官方 eapi 直链（指定 id）。
 *
 * 用于「同名重搜」的候选：候选 id 本来就是网易云 id，没有理由只走 gdstudio。
 * 实测（2026-11-29）「海屿你」在 QQ/酷狗侧全部候选失败，但同名重搜拿到的网易云
 * id 经官方 eapi 225ms 就能给出完整音频；旧实现只问 gdstudio，gdstudio 空源时
 * 整首被误判为「取不到源」。官方 eapi 的受限曲仍可能只给试听，所以这里只负责
 * 取直链，是否可用仍交给统一的 isPreviewSize 体检。
 *
 * 同时带出上游实际码率：体检按它算期望字节数，写死 128 会误判（见 brKbpsOf）。
 */
async function neteaseEapiUrl(id: string, br = 128): Promise<{ url: string; br: number }> {
  const miss = { url: '', br: 0 }
  try {
    const m = new Meting('netease')
    patchNetease(m)
    m.format(true)
    const raw = await withTimeout(m.url(id, br))
    const o = JSON.parse(raw) as Json
    const url = String(o?.url || '')
    if (!/^https?:\/\//.test(url)) return miss
    // 回落到本次请求的档位（无损 999 / 其余 128），与主 lane 口径一致
    return { url, br: brKbpsOf(o?.br, br) }
  } catch {
    return miss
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
  songMid: string,
  mediaMid: string,
  songType: string | number,
  codec: string,
  ext: string,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<string> {
  const guid = String(Math.floor(1e10 * Math.random()))
  const filename = `${codec}${mediaMid}.${ext}`
  // 2026-12-19 复测：缺少 comm 块时 CgiGetVkey 一律返回 code=10006（参数错误），
  // 带上 comm（uin/format/ct/cv）后 code=0，免费曲正常返回 purl，VIP 曲 purl 为空。
  // 另外 songmid 必须传歌曲 mid、filename 里的编码后 mid 用 file.media_mid，
  // 两者混用同样 10006（旧实现把 media_mid 同时塞进了 songmid）。
  const req = {
    comm: { uin: 0, format: 'json', ct: 24, cv: 0 },
    req_0: {
      module: 'vkey.GetVkeyServer',
      method: 'CgiGetVkey',
      param: {
        guid,
        songmid: [songMid],
        filename: [filename],
        songtype: [songType],
        uin: '0',
        loginflag: 1,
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
      const uri = await tencentVkey(
        song.mid,
        mediaMid,
        song.type ?? 0,
        codec,
        ext,
        qqHeaders,
        ctrl.signal,
      )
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
  // 2026-12-19 复测：get_res_privilege 只接受 JSON 请求体。旧实现按表单
  // （application/x-www-form-urlencoded）提交，上游固定返回 20010
  // 「param error, unmarshal failed,Value looks like object…」，于是 kugou-self 恒为空。
  // 改成 application/json 后免费曲（pay_type=0）能拿到 tracker 直链，VIP 曲 status=2 无 url。
  const pr = await fetch('http://media.store.kugou.com/v1/get_res_privilege', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      relate: 1,
      userid: '0',
      vip: 0,
      appid: 1000,
      token: '',
      behavior: 'download',
      area_code: '1',
      clientver: '8990',
      resource: [{ id: 0, type: 'audio', hash }],
    }),
    signal: AbortSignal.timeout(8000),
  }).then(
    (r) =>
      r.json() as Promise<{
        status?: number
        data?: Array<{
          url?: string
          hash?: string
          relate_goods?: Array<{ hash?: string; url?: string }>
        }>
      }>,
  )
  if (pr?.status !== 1) return ''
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
      { signal: AbortSignal.timeout(8000) },
    ).then((r) => r.json() as Promise<{ status?: number; url?: string | string[] }>)
    const u = track?.status === 1 ? track?.url : ''
    if (u) return Array.isArray(u) ? u[0] : u
  }
  return ''
}

// 同名重搜的召回与取源并发参数（见 altCandidates / url 分支第二轮的说明）。
const ALT_SEARCH_LIMIT = 30 // 召回条数：**必须多取**——上游结果里大半是翻唱与器乐版，把关会筛掉绝大多数
const ALT_CANDIDATE_LIMIT = 8 // 把关通过后最多取几个候选去要直链
const ALT_URL_CONCURRENCY = 3 // 每批同时向上游要几个直链（压制请求突发）

/** 同名重搜的候选。带上标题/歌手是为了「播的是谁的版本」这件事可查——命中后写进日志。 */
interface AltCandidate {
  id: string
  name: string
  artist: string
}

/**
 * 从上游「同名搜索」结果里挑出**确实是这首歌演唱版**的候选。
 *
 * 为什么必须逐条甄别（本次修复的核心）：旧实现只排除当前曲目 id，其余照单全收，
 * 于是「按歌名重搜」拿到的第一条往往不是原曲。实测（2026-11-15）gdstudio 搜
 * 「晴天 周杰伦」返回的 20 条里**没有一条是周杰伦原唱**：
 *   `晴天 (原唱 周杰伦)/RyaVocal`、`晴天 (女声版)/GYBeat`、`晴天/梦里啥都有`、
 *   `晴天 (弦乐版)`、`晴天(DJ版)`、`晴天 (钢琴版) [原唱: 周杰伦]` …
 * 而器乐版/伴奏版的**时长与原曲几乎一致**，`isPreviewSize` 的字节数体检完全拦不住，
 * 于是一首版权受限的歌会「成功」播出纯伴奏——用户听到的就是「只有伴奏、没有人声」。
 *
 * 四道关，任一不过即弃用：
 *   ① 标题归一化后与原曲完全相等（挡串烧、同名不同曲）
 *   ② 非演唱版标记（挡伴奏/卡拉OK/纯器乐，含括号里的「钢琴版」「弦乐版」）
 *   ③ 歌手必须有交集（挡翻唱——没有它，上表里 19/20 条都会被放行）
 *   ④ 时长接近（挡片段、现场超长版；两侧任一未知则跳过）
 *
 * 双失守（既没歌手信息、也不知道时长）时整条 lane 放弃：那样只剩标题在把关，
 * 而标题连「晴天 (弦乐版)」都放得过去。宁可这首取不到源，也不播错歌。
 */
export function pickAltCandidates(
  list: Array<Record<string, unknown>>,
  name: string,
  artist: string,
  durationSec: number,
  excludeId: string,
): AltCandidate[] {
  const wantTitle = normTitle(name)
  const wantArtists = artistSet(artist)
  const tol = Math.max(10, Math.round(durationSec * 0.05))
  if (!wantTitle || (wantArtists.size === 0 && durationSec <= 0)) return []

  const scored: Array<{ c: AltCandidate; gap: number }> = []
  for (const it of list) {
    const rawId = it?.url_id ?? it?.id
    if (rawId == null || (typeof rawId !== 'string' && typeof rawId !== 'number')) continue
    const id = String(rawId)
    // 排除当前这首：它已被判定为只给试听片段，再取一次是重复劳动
    if (id === excludeId) continue
    const rawName = String(it?.name ?? it?.title ?? '')
    if (!rawName) continue
    // ① 同名（去括号后完全相等）
    if (normTitle(rawName) !== wantTitle) continue
    // ② 排除伴奏 / 纯器乐
    if (isNonVocalVersion(rawName)) continue
    const rawArtist = Array.isArray(it?.artist)
      ? (it.artist as unknown[]).map((a) => String(a ?? '')).join('/')
      : String(it?.artist ?? '')
    // ③ 歌手交集
    if (wantArtists.size > 0) {
      const got = artistSet(rawArtist)
      let inter = false
      for (const a of got)
        if (wantArtists.has(a)) {
          inter = true
          break
        }
      if (!inter) continue
    }
    // ④ 时长接近
    const dur = Number(it?.duration ?? 0) || 0
    if (durationSec > 0 && dur > 0 && Math.abs(dur - durationSec) > tol) continue
    const gap = durationSec > 0 && dur > 0 ? Math.abs(dur - durationSec) : Number.POSITIVE_INFINITY
    scored.push({ c: { id, name: rawName, artist: rawArtist }, gap })
  }
  // 时长最接近的优先：同一首歌的重传/现场版里，与原曲等长的那条最可能是原版音源
  scored.sort((a, b) => a.gap - b.gap)
  return scored.slice(0, ALT_CANDIDATE_LIMIT).map((s) => s.c)
}

/**
 * 用「歌名 + 歌手」重搜同曲目的**其他可播版本**，返回通过甄别的候选。
 *
 * 背景：gdstudio 上游现已只支持 netease/joox 搜索，且 joox 搜得到却取不到直链
 * （types=url 返回空 url），原「酷我以歌搜歌」跨源方案彻底失效；改为主源受限时
 * 重搜网易云的其他资源——同一艺人重新上传的版本、现场版常不受同一份版权限制。
 *
 * 这是**当前唯一真正有效的回退**：实测（2026-10）腾讯/酷狗自研直链对这批版权受限曲
 * 16/16 全部失败，最终供源的仍是本路径（via=netease-alt）。因此它的耗时直接决定
 * 「取源很久」的体感。
 *
 * 召回分两级，都是「先召回、后甄别」，甄别口径只有 `pickAltCandidates` 一份：
 *   A. 官方 eapi 搜索：结果准确，且带歌手与时长（时长是 ④ 那道关的前提）
 *   B. gdstudio 中继搜索：仅在 A 失败/零命中时兜底；它的网易云搜索质量极差
 *      （见 pickAltCandidates 注释），所以不能当主召回
 *
 * 只返回候选不返回直链：直链获取由调用方**分批 + 边取边验**进行（见 url 分支），
 * 避免「先把候选直链全取完再体检」——体检端只需第一条可用的，多取的每条都要
 * 白等约 1.3s 上游耗时（这正是旧实现 5-10 秒的主要来源）。
 */
async function altCandidates(
  name: string,
  artist: string,
  durationSec: number,
  excludeId: string,
): Promise<AltCandidate[]> {
  const keyword = `${name} ${artist}`.trim() || name

  // 召回 A：官方 eapi 搜索
  try {
    const m = new Meting('netease')
    patchNetease(m)
    m.format(true)
    const raw = await withTimeout(m.search(keyword, { type: 1, limit: ALT_SEARCH_LIMIT }))
    const arr = JSON.parse(raw) as unknown
    if (Array.isArray(arr)) {
      const picked = pickAltCandidates(
        arr as Array<Record<string, unknown>>,
        name,
        artist,
        durationSec,
        excludeId,
      )
      if (picked.length) return picked
    }
  } catch {
    // 风控 / 超时 / 响应非 JSON：退召回 B
  }

  // 召回 B：gdstudio 中继
  const list = await gdJson(
    `?types=search&source=netease&name=${encodeURIComponent(keyword)}&count=20&pages=1&br=${GDSTUDIO_BR}`,
  )
  if (!Array.isArray(list)) return []
  return pickAltCandidates(
    list as Array<Record<string, unknown>>,
    name,
    artist,
    durationSec,
    excludeId,
  )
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
//
// 前置条件：**url 已通过 assertPublicTarget 复检**（唯一调用方 acceptCandidate 已完成）。
// 不在此处再查一次，是因为该函数会对同一个候选多付一次 DNS 解析；而「候选地址必须
// 是公网」这条约束已经收在 acceptCandidate 这个唯一入口上，新加候选来源也绕不过去。
async function isPreviewClip(url: string, durationSec: number, brKbps = 0): Promise<boolean> {
  // 时长未知时无从判定，直接放行（与 isPreviewSize 的保守策略一致）。
  // ⚠️ 这里**不再**做 SSRF 复检：它已无条件前移到唯一调用方 acceptCandidate。
  // 留在这里反而危险 —— 这条早退会让复检整段失效（时长未知的歌直接被放行）。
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
 * 酷狗风格日推条目 → 与 search 同构的曲目。
 *
 * 三处必须归一，否则前端拿到的字段与其它源不一致：
 *   - 曲名：`songname` 是干净的；`ori_audio_name` 有时带「歌手 - 」前缀，只作兜底；
 *   - 歌手：`author_name` 用「、」分隔（`splitArtists` 认得），统一拆成数组；
 *   - 时长：`time_length` 已是**秒**，不要再换算。
 * 没有 hash 或曲名的条目直接丢弃——酷狗的 `hash` 就是播放主键，缺了它取不了源。
 */
function toKugouSongs(list: KugouSongItem[]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = []
  for (const t of list) {
    const hash = String(t.hash || '')
    const name = String(t.songname || t.ori_audio_name || '').trim()
    if (!hash || !name) continue
    const artist = String(t.author_name || t.singername || '')
      .split(/[、/&,，]/)
      .map((s) => s.trim())
      .filter(Boolean)
    const dur = Number(t.time_length || t.duration || 0)
    out.push({
      id: hash,
      name,
      artist,
      duration: Number.isFinite(dur) && dur > 0 ? Math.round(dur) : 0,
      cover: String(t.sizable_cover || '').replace('{size}', '300'),
      source: 'kugou',
    })
  }
  return out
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
 * 网易云「推荐新音乐」条目（匿名可用）。
 *
 * `/eapi/personalized/newsong`：20 首推荐新音乐，字段含 `song.id/name/artists/album/duration`。
 * 这是「当下在流行什么」的外部信号，比榜单更接近官方推荐口径（官方依据播放/收藏热度）。
 */
interface PersonalizedSong {
  id?: number | string
  name?: string
  artists?: Array<{ name?: string }>
  album?: { picUrl?: string }
  duration?: number
}

/**
 * 取网易云「推荐新音乐」——日推候选池的「热度/新鲜度」来源（匿名可用）。
 *
 * 与 `simiSong` 不同：它不需要种子，直接返回官方的推荐新歌，是冷启动与探索通道的
 * 优质补充。字段对齐 search 分支（duration 换算秒、artist 为字符串数组、cover 转 https）。
 */
async function fetchPersonalizedNewsong(): Promise<Array<Record<string, unknown>>> {
  const o = (await eapiPost('/api/personalized/newsong', {})) as {
    result?: PersonalizedSong[]
  } | null
  const list = Array.isArray(o?.result) ? o.result : []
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
 * 取网易云「歌手热门单曲」——画像 top 歌手的候选 + 热度打分来源（匿名可用）。
 *
 * `/eapi/v1/artist/songs`：每页 100 首，带 `popularity`（热度，可直接进打分）与 `fee`。
 * 用途：相似通道候选不足时，用画像 top 歌手的热门曲扩充候选池，且 popularity 让
 * 「热门」与「冷门」在打分里拉开差距，避免纯随机洗牌把冷门翻唱顶上来。
 */
async function fetchArtistSongs(artistId: string): Promise<Array<Record<string, unknown>>> {
  const o = (await eapiPost('/api/v1/artist/songs', {
    id: artistId,
    // 每页上限，取 50 已足够扩充候选（画像 top 歌手通常 1~2 位，不翻页）
    limit: 50,
    offset: 0,
  })) as { songs?: Array<PersonalizedSong & { popularity?: number }> } | null
  const list = Array.isArray(o?.songs) ? o.songs : []
  return list
    .filter((s) => s && s.id !== undefined && s.name)
    .map((s) => ({
      id: s.id,
      name: s.name || '',
      artist: (s.artists || []).map((a) => a.name).filter(Boolean),
      duration: s.duration && s.duration > 0 ? Math.round(s.duration / 1000) : 0,
      cover: s.album?.picUrl ? s.album.picUrl.replace(/^http:\/\//, 'https://') : '',
      // popularity 是热度打分的关键输入：保留原始值，前端 score.ts 归一化
      popularity: typeof s.popularity === 'number' ? s.popularity : 0,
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
  // 只有 toplist 不需要 id；kgStyle 用 tags 参数定位，personalized 走固定推荐端点，也不用 id
  const needsId = type !== 'toplist' && type !== 'kgStyle' && type !== 'personalized'
  if (!id && needsId) return json({ error: 'missing id' }, 400)
  // 自研/高成本端点一律校验 token：它们绕过 meting、直连上游，最容易被当成公开代理。
  // personalized / artistSongs 同理（直连网易推荐与歌手热门曲接口），此前漏在校验之外。
  if (
    type === 'url' ||
    type === 'lrc' ||
    type === 'simi' ||
    type === 'kgStyle' ||
    type === 'personalized' ||
    type === 'artistSongs'
  ) {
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

  // 网易「推荐新音乐」：日推候选池的「热度/新鲜度」来源，匿名可用、无需种子。
  // 与 simi 同层：只取数、字段归一，不决定「用几首、怎么排」。
  if (type === 'personalized') {
    try {
      return json(await fetchPersonalizedNewsong())
    } catch (e) {
      return json({ error: 'upstream error', detail: String(e) }, 502)
    }
  }

  // 网易「歌手热门单曲」：画像 top 歌手的候选扩充 + popularity 热度打分来源。
  if (type === 'artistSongs') {
    try {
      return json(await fetchArtistSongs(id))
    } catch (e) {
      return json({ error: 'upstream error', detail: String(e) }, 502)
    }
  }

  // 酷狗「今日风格日推」：日推的曲风候选池。
  // 只做取数与字段归一（`tags` → 一批歌），不决定「用哪几个标签」「配几首」——
  // 那是渲染层策略（src/lib/kugouTags.ts + dailyRecommend.ts），与 simi 同一分层。
  if (type === 'kgStyle') {
    const tags = (query.get('tags') || id || '')
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean)
    if (tags.length === 0) return json({ error: 'missing tags' }, 400)
    try {
      return json(toKugouSongs(await fetchKugouStyleSongs(tags)))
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
        if (server === 'tencent') {
          // 腾讯：meting format(true) 会把 `interval`（秒）丢掉，只剩歌名/歌手/mid。
          // 日推的「种子身份核验」必须靠时长（同名异版/盗版片段只能靠它区分），
          // 所以这里与酷狗一样走 format(false) 自己组装，字段对齐 search 分支输出。
          meting.format(false)
          const rawText = await withTimeout(meting.search(id, { type: 1, limit }))
          meting.format(true)
          type TencentItem = {
            mid?: string
            name?: string
            title?: string
            interval?: number
            singer?: Array<{ name?: string }>
            album?: { name?: string; mid?: string }
          }
          let info: TencentItem[] = []
          try {
            info =
              (JSON.parse(rawText) as { data?: { song?: { list?: TencentItem[] } } })?.data?.song
                ?.list ?? []
          } catch {
            info = []
          }
          return json(
            info
              .map((t) => ({
                id: String(t.mid || ''),
                name: String(t.name || t.title || ''),
                artist: (t.singer ?? []).map((s) => String(s.name || '')).filter(Boolean),
                album: String(t.album?.name || ''),
                duration: Number(t.interval) > 0 ? Number(t.interval) : 0,
                cover: t.album?.mid
                  ? `https://y.gtimg.cn/music/photo_new/T002R300x300M000${t.album.mid}.jpg?max_age=2592000`
                  : '',
                source: 'tencent',
              }))
              .filter((s) => s.id && s.name),
          )
        }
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
    // eapi 兜底通道的请求档位：无损档请求 999（让上游返回它能给的更高码率，
    // 实际码率仍以响应里的 br 为准）；高音质档与标准档保持 128k。
    const eapiBr = quality === 'lossless' ? GDSTUDIO_BR_LOSSLESS : 128
    const eapiPromise = withTimeout(meting.url(id, eapiBr)).catch(() => 'null')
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
    // 星海音乐源 API（免密钥公共源）：与其它候选同时发起；仅网易云 id 可用
    const xinghaiPromise =
      server === 'netease'
        ? xinghaiUrl(id, quality).catch(() => ({ url: '', br: 0 }))
        : Promise.resolve({ url: '', br: 0 })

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
    // 每条候选都携带自身**实际码率**：eapi 取上游返回的 br（缺失回落本次请求档位
    // eapiBr：无损 999 / 其余 128），自研直链按 128，gdstudio 系取上游响应的实际
    // 返回音质 —— 码率必须如实反映，否则体检会按错误期望字节数误判（见 isPreviewSize 注释）。
    // gdstudio 还额外带上精确字节数，免去体检的 HEAD 往返。
    // gdstudio / injahow 都是网易云系中继，只对 netease 的歌曲 id 有效；
    // 对 tencent/kugou 的 mid/hash 只会白白多两次无效上游请求，故仅网易云开启
    // （非 netease 时对应 promise 已解析为空候选，下面的空值判断会跳过）。
    // 跨源兜底（酷我）：与其它候选**同时**发起，但排在 lanes 末尾，只有在前面几条全落空后
    // 才会被 await —— 那时它早已就绪，等于零额外等待。
    // 必须在 durationSec 确定之后再发起：严格匹配需要时长（见 sources/kuwo.ts 的 ④）。
    // 源自己保证失败静默（返回 null），这里再 catch 一层兜住实现 bug。
    const metaPromise = resolveByMetaSources(
      { name, artist, duration: durationSec },
      { assertPublic: assertPublicTarget, isPreview: isPreviewSize },
    ).catch(() => null)
    // 网易云补充中继（方案 C）：与其它候选同时发起、排在 gdstudio/injahow 之后 await；
    // 仅网易云 id 可用（各家均按网易云 id 解析），非 netease 不发无效请求。
    const relayPromise =
      server === 'netease'
        ? resolveExtraNeteaseRelay(id, quality).catch(() => null)
        : Promise.resolve(null)

    const lanes: Array<{
      promise: Promise<Omit<Candidate, 'via'> & { via?: string }>
      via: string
    }> = [
      // 平台自研直链优先：tencent 走 vkey，kugou 走 tracker
      { promise: selfUrlPromise.then((url) => ({ url, br: 128 })), via: `${server}-self` },
      {
        // meting 取回的直链：netease 是官方 eapi，tencent/kugou 是各自平台接口。
        // 标签必须带上 server —— 旧实现一律写死 'netease-eapi'，于是「QQ 源取源失败」
        // 在日志/诊断里会显示成「网易云 eapi 失败」，把排查引向完全错误的方向
        // （实测踩过：误判成网易云风控，实际是腾讯侧取不到 vkey）。
        promise: eapiPromise.then((raw) => {
          try {
            const o = JSON.parse(raw) as Record<string, unknown>
            return {
              url: String(o?.url || ''),
              // 码率取上游实际返回的 br（meting 的 netease urlDecode 已把 bps 换成 kbps）。
              // 写死 128 会按错误期望字节数体检：上游实际给 64k 时 ratio 恰在阈值边界，
              // 完整音频会被判成试听片段（已知高频模式「码率写死」）。缺失时回落到
              // 本次请求档位 eapiBr（无损 999 / 其余 128）。
              br: brKbpsOf(o?.br, eapiBr),
            }
          } catch {
            return { url: '', br: eapiBr }
          }
        }),
        via: `${server}-meting`,
      },
      // 星海音乐源 API（免密钥公共源）：紧跟官方 eapi —— VIP 曲 eapi 只给试听片段被拦下后，
      // 它能在 0.2~0.7s 内给出完整 128k/320k/FLAC；排在 gdstudio 之前，避免被其故障拖慢。
      { promise: xinghaiPromise, via: 'xinghai' },
      { promise: gdPromise, via: 'gdstudio' },
      { promise: injahowPromise.then((url) => ({ url, br: 128 })), via: 'injahow' },
      // 补充中继（方案 C）：gdstudio 挂掉时的替代通道；via 由命中源自报（relay / chksz / oiapi）
      {
        promise: relayPromise.then((h) =>
          h ? { url: h.url, br: h.br, size: h.size, via: h.via } : { url: '', br: 0, size: 0 },
        ),
        via: 'relay',
      },
      // 酷我：跨平台兜底（按歌名+歌手搜索，与 server 无关），严格匹配通过才会命中。
      // 排在 netease-alt 之前 —— 它匹配的是**原曲**（标题/歌手/时长三重把关），
      // 而 netease-alt 拿到的是同名异传（翻唱/重传/现场），原曲优先。
      // via 用源自己上报的 id（注册表里的 source.id），新加源不必改这里
      {
        promise: metaPromise.then((h) =>
          h ? { url: h.url, br: h.br, size: h.size, via: h.via } : { url: '', br: 0, size: 0 },
        ),
        via: 'meta',
      },
    ]

    // 音质档位重排：high / lossless 时把能给出 320k/无损的通道提到最前。
    // 顺序为 [xinghai, gdstudio]：星海实测 0.2~0.7s 且当前可用；gdstudio 仍是重要来源但
    // 2026-12-19 起整站故障（503/超时，另有熔断冷却），排在星海之后避免拖慢高档取源。
    // 两条都失败时后面的 128k 候选照常兜底，不会比标准档更差。
    if (quality !== 'standard' && server === 'netease') {
      const front = ['xinghai', 'gdstudio']
        .map((via) => {
          const idx = lanes.findIndex((l) => l.via === via)
          return idx >= 0 ? lanes.splice(idx, 1)[0] : null
        })
        .filter((l): l is (typeof lanes)[number] => l !== null)
      lanes.unshift(...front)
    }

    // 第一轮：用已到手的候选体检。命中即返回——绝大多数正常曲目到此结束，
    // 完全不必再触发昂贵的「同名重搜」。
    let fast: { url: string; via: string } | null = null
    let previewRejected = 0
    for (const lane of lanes) {
      const c = await lane.promise
      if (!c.url) continue
      // 优先用候选自报的渠道（跨源注册表会给出 'kuwo' 这类真实源名），否则用 lane 的标签
      const hit = await acceptCandidate({ ...c, via: c.via || lane.via }, durationSec)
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
    //
    // 2c 延迟重试与同名重搜**并行**（见下方 lateGd）：第一轮的 gdstudio 可能只是
    // 撞上瞬时 503，而 `altCandidates` 会排除当前 id。旧实现把重试排在全链最后，
    // 于是一首「自身 id 明明有完整源、只是被 503 拦下」的歌要先把 8 条候选全部
    // 走完才重试（实测「天龙八部之宿敌」23.9s、「我不难过」43.1s）。改成延迟
    // 2s 后与同名重搜赛跑，重试命中就立刻返回，不必为空跑的候选付时间。
    if (name || server === 'netease') {
      let settled = false
      // 同名候选只召回一次：延迟重试与主回退共用同一份结果，避免同一次播放
      // 对网易云搜索发两遍请求（搜索本身也有风控与耗时）。
      const altListPromise = name
        ? altCandidates(name, artist, durationSec, id)
        : Promise.resolve([])
      const lateGd: Promise<{ url: string; via: string; picked?: string } | null> = (async () => {
        let retryId = ''
        let picked = ''
        if (server === 'netease') {
          // 网易云当前曲：同 id 重试，版本必然不变
          retryId = id
        } else {
          // QQ/酷狗当前曲：当前 id 不是网易云 id，重试同名候选的第一条（已通过甄别）
          const altList = await altListPromise
          if (altList[0]) {
            retryId = altList[0].id
            picked = `${altList[0].name} — ${altList[0].artist}`
          }
        }
        if (!retryId) return null
        // 2s 是给 Cloudflare 限流窗口留的冷却时间：第一轮刚撞过 503，
        // 立刻重发仍会被拦；2s 后单独请求该 id 实测可稳定拿到完整 320k。
        await new Promise((r) => setTimeout(r, 2000))
        if (settled) return null
        const g = await gdstudioUrl(retryId, gdBr).catch(() => EMPTY_GD)
        if (!g.url) return null
        const hit = await acceptCandidate({ ...g, via: 'gdstudio-retry' }, durationSec)
        return hit ? { url: hit.url, via: hit.via, picked } : null
      })()

      const tryAltLane = async (): Promise<{
        url: string
        via: string
        picked?: string
      } | null> => {
        if (!name) return null
        const altList = await altListPromise
        for (let i = 0; i < altList.length; i += ALT_URL_CONCURRENCY) {
          const batch = altList.slice(i, i + ALT_URL_CONCURRENCY)

          // 2a. 官方 eapi 优先：同名重搜拿到的本来就是网易云 id，官方接口能给出
          // 完整音频时不必等 gdstudio（后者常 1.3s 起、还可能 503/空源）。
          // 三条并发取直链后统一体检；命中即返回，不再发起 gdstudio 请求。
          const officialList = await Promise.all(
            batch.map(async (c) => {
              const e = await neteaseEapiUrl(c.id, eapiBr)
              return e.url
                ? {
                    candidate: c,
                    source: { url: e.url, br: e.br, via: 'netease-eapi-alt' } as Candidate,
                  }
                : null
            }),
          )
          const official = officialList.filter(
            (x): x is { candidate: AltCandidate; source: Candidate } => x !== null,
          )
          const officialHit = await firstAcceptable(
            official.map((x) => x.source),
            durationSec,
          )
          if (officialHit) {
            const pickedC = official.find(
              (x) => normalizeCandidateUrl(x.source.url) === officialHit.url,
            )?.candidate
            return {
              url: officialHit.url,
              via: officialHit.via,
              picked: pickedC ? `${pickedC.name} — ${pickedC.artist}` : '',
            }
          }

          // 2b. 官方 eapi 全是试听/空源时才走 gdstudio：它偶发 503，但仍是
          // 版权受限曲最可能给完整 320k 的通道。
          // catch 兜底：任一候选异常不应拖垮整条回退链，只当它是空候选
          const got = await Promise.all(
            batch.map((c) => gdstudioUrl(c.id, gdBr).catch(() => EMPTY_GD)),
          )
          // 码率与字节数都带上游响应值（见 gdstudioUrl 说明），体检因此不必发 HEAD
          const alts: Candidate[] = got
            .filter((g) => g.url)
            .map((g) => ({ ...g, via: 'netease-alt' }))
          const altHit = await firstAcceptable(alts, durationSec)
          if (altHit) {
            // picked：命中的是**哪个版本**。这条 lane 拿到的是「同名异传」，
            // 一旦用户反馈「播的不是原唱」，日志里必须能直接看出播了谁唱的哪一版，
            // 否则只能靠复现猜（旧实现只打 via，无法归因）。
            const k = got.findIndex((g) => g.url && normalizeCandidateUrl(g.url) === altHit.url)
            return {
              url: altHit.url,
              via: altHit.via,
              picked: k >= 0 ? `${batch[k].name} — ${batch[k].artist}` : '',
            }
          }
        }
        return null
      }

      const altTask = tryAltLane()
      const winner = await Promise.race([altTask, lateGd])
      if (winner) {
        settled = true
        cacheSet(cacheKey, winner.url, winner.via)
        return json({
          url: winner.url,
          via: winner.via,
          rejected: previewRejected,
          picked: winner.picked,
        })
      }
      // race 先返回 null（某一路先失败）时另一路可能还在跑：都等完再决定，
      // 避免「同名重搜刚失败、同 id 重试马上成功」被提前判成无源。
      const [altRes, lateRes] = await Promise.all([altTask, lateGd])
      const res = altRes || lateRes
      if (res) {
        settled = true
        cacheSet(cacheKey, res.url, res.via)
        return json({ url: res.url, via: res.via, rejected: previewRejected, picked: res.picked })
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
