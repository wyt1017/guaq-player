// guaq-media 自定义协议：本地缓存音频流（支持 Range）+ 远端封面代理。
//
// 为什么需要：
//   1. <audio> 要能拖拽进度条，就必须走 Range；file:// 不可靠，裸路径在渲染层
//      也不安全（等于把任意文件读权限交给页面）。
//   2. 渲染层要把封面画进 canvas 取色、也要喂给 <img>，而网易云 CDN 不带 CORS 头，
//      走主进程 net.fetch 转发后同源且带 CORS 头，取色与频谱才可用。
import { net, protocol } from 'electron'
import { createReadStream } from 'node:fs'
import { open, readFile, stat } from 'node:fs/promises'
import { isIP } from 'node:net'
import { extname, join, resolve as resolvePath, sep } from 'node:path'
import { Readable } from 'node:stream'
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web'
import { getAudioCacheDir } from './audioCache'
import { bgFilenameAllowed, bgTypeInfo, getBackgroundsDir } from './background'
import { dlog } from './log'
import { assertPublicTarget } from '../server/music'

export const MEDIA_SCHEME = 'guaq-media'

// 把 guaq-media 映射到「远端封面代理」与「本地缓存音频」两种用途。
// registerSchemesAsPrivileged 必须在 app ready 之前调用，否则协议无法生效；
// 本模块在 main.ts 顶部被 import，其顶层求值即发生在 app ready 之前。
protocol.registerSchemesAsPrivileged([
  {
    scheme: MEDIA_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
      // 允许该协议参与 CORS 检查：渲染层要把背景素材画进 canvas 采样亮度
      // （见 src/lib/bgLuma.ts）。没有它，跨源 canvas 会被污染、getImageData
      // 直接抛 SecurityError。只有明确带 ACAO 头的响应（见 bg 分支）才会被放行，
      // 音频/封面代理仍保持原有行为。
      corsEnabled: true,
      bypassCSP: false,
    },
  },
])

// ── 本地音频文件服务 ───────────────────────────────────────────────
// 只允许读 audio-cache 目录内的音频缓存文件（.mp3 / .flac），其余一律 403。

/**
 * 缓存文件扩展名白名单。
 *
 * 必须与 audioCache.audioCachePath 的产出**完全一致**：那里标准档/320k 写 `.mp3`，
 * 无损档写 `.flac`。此前这里只认 `.mp3`，于是无损档落盘成功后一律 403 ——
 * 第一次播放（下载完即返回路径）被协议层拒掉，第二次播放命中缓存更直接，
 * 表现就是「切到无损就播不了」，且日志上只有 local 403，看不出是白名单的问题。
 * 导出仅为 scripts/media-cache-verify.mjs 能断言这条白名单（主进程无其他调用方）。
 */
const AUDIO_CACHE_EXTS = new Set(['.mp3', '.flac'])

export function localAudioAllowed(path: string): boolean {
  // 每次调用现取缓存目录（getAudioCacheDir 惰性求值，见 audioCache.ts 的说明）：
  // 若缓存成模块常量，dev 期 setPath 改 userData 后会与真实写盘目录不一致，
  // 导致「文件明明落地了却一律 403」。
  const base = resolvePath(getAudioCacheDir())
  const target = resolvePath(path)
  // 防目录穿越：必须严格落在缓存目录内，且不能只靠前缀相似（xx-evil 目录）
  if (target !== base && !target.startsWith(base + sep)) return false
  return AUDIO_CACHE_EXTS.has(extname(target).toLowerCase())
}

/**
 * 按文件头嗅探音频容器，返回给 <audio> 的正确 MIME。
 *
 * 为什么不能写死 audio/mpeg：缓存槽位统一命名 `.mp3`（见 audioCachePath），但新接入的
 * B 站源落盘的是 **AAC in MP4**（文件头偏移 4 是 `ftyp`）。若仍标 `audio/mpeg`，
 * Chromium 会把 MP4 容器交给 MP3 解码器，直接 SRC_NOT_SUPPORTED —— 文件完整、字节数对、
 * 就是不发声，而且从日志上完全看不出问题（下载成功、local 200/206 都正常）。
 * 这里只读前 12 字节，Range 请求每次重读一次（一次 open+read，代价可忽略）。
 */
async function sniffAudioMime(file: string): Promise<string> {
  try {
    const fh = await open(file, 'r')
    try {
      const buf = Buffer.alloc(12)
      const { bytesRead } = await fh.read(buf, 0, 12, 0)
      if (bytesRead >= 8 && buf.subarray(4, 8).toString('latin1') === 'ftyp') return 'audio/mp4'
      if (bytesRead >= 4 && buf.subarray(0, 4).toString('latin1') === 'fLaC') return 'audio/flac'
      return 'audio/mpeg'
    } finally {
      await fh.close()
    }
  } catch {
    // 读不到头就当 mp3：这是历史缓存（全部 mp3）的实际情形，保持旧行为
    return 'audio/mpeg'
  }
}

/** 封面代理允许的最大响应体积（封面几 MB 足够，防代理被当成大文件下载器） */
export const MAX_PROXY_BYTES = 8 * 1024 * 1024

/**
 * 把 IPv4-mapped IPv6（`::ffff:` 前缀）还原成点分十进制 IPv4。
 *
 * 为什么要单独处理十六进制压缩形式：WHATWG URL 会先把 `::ffff:127.0.0.1`
 * 规范化成 `[::ffff:7f00:1]`，此时 `ip.slice(7)` 得到 `7f00:1`，
 * `isIP()` 返回 6 而非 4，仅靠「剥前缀后按 IPv4 判段」的分支永远不会命中，
 * 内网/云元数据地址仍会被当成公网放行。故这里对两段十六进制做显式还原。
 */
function mappedV4(ip: string): string | null {
  if (!ip.startsWith('::ffff:')) return null
  const rest = ip.slice(7)
  if (isIP(rest) === 4) return rest
  const m = rest.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i)
  if (!m) return null
  const hi = parseInt(m[1], 16)
  const lo = parseInt(m[2], 16)
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
}

/**
 * 判断是否为私网 / 本机地址。SSRF 防护的核心：代理绝不能被用来探测内网服务
 * 或云元数据端点（169.254.169.254）。
 *
 * 必须先用 node:net 的 isIP 规范化，再判段：仅做字符串前缀匹配会被
 * IPv4-mapped IPv6 形态绕过 —— `::ffff:127.0.0.1` / `::ffff:169.254.169.254`
 * 这类地址既非 IPv4 字面量、也不命中 fc00/fe80 前缀，会被误判为公网。
 */
export function isPrivateHost(hostname: string): boolean {
  // 先剥方括号（IPv6 字面量）再剥**末尾点**：WHATWG URL 会把 `localhost.` 这类
  // FQDN 绝对形式原样保留（尾点表示「根域」），若不清掉，下面的 `ip === 'localhost'`
  // 与 `endsWith('.localhost')` 前缀匹配都会被 `localhost.` 反向绕过，导致本机/内网
  // 地址被当成公网放行（SSRF）。末尾点对 DNS 解析无实质影响，剥掉不影响可达性。
  const ip = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
  const mapped = mappedV4(ip)
  if (mapped) return isPrivateHost(mapped)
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
  if (v === 6) {
    // 唯一本地地址(fc00::/7) 与 链路本地(fe80::/10) 及未指定地址 ::
    return /^f[cd]/i.test(ip) || /^fe[89ab]/i.test(ip) || ip === '::'
  }
  return false
}

/**
 * 流式读取响应体并施加体积上限。
 * 先 await resp.arrayBuffer() 再比对上限的写法会放过 chunked（无 content-length）
 * 的响应：整个响应已被读进主进程内存才判超限。改为逐块累计，一旦超阈值立即
 * cancel 上游流并放弃，避免代理成为把任意大响应读进内存的入口。
 *
 * 内存峰值：上游给了可信 `content-length` 时**预分配精确大小、按偏移就地写入**，
 * 峰值 1× body，结束时用 `subarray` 交出视图（零拷贝）。
 * 原实现把每块 push 进 chunks 再 `new Uint8Array(total)` 拷一遍，峰值 2×
 * （封面代理上限 8MB → 16MB 瞬态），且 N 个 chunk 全是独立小对象会被计入 GC。
 *
 * @returns 未超限时返回完整字节；超限返回 null。
 */
export async function readBodyCapped(resp: Response, max: number): Promise<Uint8Array | null> {
  const declared = Number(resp.headers.get('content-length') || 0)
  if (declared > max) {
    await resp.body?.cancel().catch(() => {})
    return null
  }
  const reader = resp.body?.getReader()
  if (!reader) {
    const buf = new Uint8Array(await resp.arrayBuffer())
    return buf.byteLength > max ? null : buf
  }

  // 主缓冲：长度可信时预分配。declared 为 0（chunked）时退化为追加模式。
  const out = declared > 0 ? new Uint8Array(declared) : null
  let off = 0
  // content-length **少报**时溢出的块。正常路径恒为空，只在撒谎的上游上出现。
  const overflow: Uint8Array[] = []
  let overflowLen = 0

  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      // 上限判定要算上两条路径已写入的字节，缺一项都会让 chunked 响应绕过限制
      if (off + overflowLen + value.byteLength > max) {
        await reader.cancel().catch(() => {})
        return null
      }
      if (out && off + value.byteLength <= out.length) {
        out.set(value, off)
        off += value.byteLength
      } else {
        overflow.push(value)
        overflowLen += value.byteLength
      }
    }
  } catch {
    await reader.cancel().catch(() => {})
    return null
  }

  // 常见路径：完全命中声明长度 → 直接交出（末尾不足时用视图裁掉尾部）
  if (out && overflowLen === 0) return off === out.length ? out : out.subarray(0, off)

  // 无 declared / 少报：合并一次。这条路径本来就没有更优解（长度未知无法预分配）
  const merged = new Uint8Array(off + overflowLen)
  if (out && off > 0) merged.set(out.subarray(0, off), 0)
  let w = off
  for (const c of overflow) {
    merged.set(c, w)
    w += c.byteLength
  }
  return merged
}

/**
 * 封面代理的地址校验：只放行公网 http/https。
 *
 * 不采用 CDN 主机白名单——封面来自网易云(p*.music.126.net)、QQ(y.gtimg.cn)、
 * 酷狗(imge.kugou.com) 等多个 CDN 且可能变化，白名单过窄会静默弄坏封面。
 * 这里封住真正的风险面：非 http(s) 协议（尤其 file:// 可读本地文件）与内网地址。
 */
export function isAllowedMediaTarget(raw: string): boolean {
  if (!raw) return false
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return false
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
  if (isPrivateHost(u.hostname)) return false
  return true
}

// ── 封面共享缓存（guaq-media://proxy 与 media:fetch IPC 两条路径共用）────────
//
// 同一张封面此前会被两条路径各下载一遍：proxy 服务 <img>/取色/点云，
// media:fetch 服务 MediaSession artwork（useMediaSession.ts）。统一走
// fetchCoverCapped 后，主进程对同一 URL 只真正发一次网络请求。
//
// LRU 双上限：条数 32 + 字节预算 24MB；单条 >2MB 不缓存（封面常态几十~几百
// KB，2MB 已远超常态，防单条异常响应挤占整个预算）。body 是共享 Uint8Array：
// protocol Response 与结构化克隆都只读不写，命中缓存零网络零额外拷贝。

/** 封面/媒体代理的统一返回结构，与 preload 的 MediaPayload 同形 */
export interface CoverFetchResult {
  ok: boolean
  status: number
  mime: string
  body: Uint8Array
  error?: string
}

const COVER_CACHE_CAP = 32
const COVER_CACHE_BYTES = 24 * 1024 * 1024
const COVER_CACHE_MAX_ENTRY = 2 * 1024 * 1024

const coverCache = new Map<string, { mime: string; body: Uint8Array }>()
let coverCacheBytes = 0
/** 同 URL 并发请求去重：共享同一次下载的 Promise */
const coverInflight = new Map<string, Promise<CoverFetchResult>>()

function coverCachePut(url: string, mime: string, body: Uint8Array): void {
  if (body.byteLength > COVER_CACHE_MAX_ENTRY) return
  const prev = coverCache.get(url)
  if (prev) {
    coverCacheBytes -= prev.body.byteLength
    coverCache.delete(url)
  }
  coverCache.set(url, { mime, body })
  coverCacheBytes += body.byteLength
  while (coverCache.size > COVER_CACHE_CAP || coverCacheBytes > COVER_CACHE_BYTES) {
    const oldest = coverCache.keys().next().value
    if (oldest === undefined) break
    const v = coverCache.get(oldest)
    coverCacheBytes -= v ? v.body.byteLength : 0
    coverCache.delete(oldest)
  }
}

async function doFetchCover(url: string): Promise<CoverFetchResult> {
  // 只放行公网 http/https：这条入口由渲染层用任意 url 参数驱动，不加校验就等于
  // 把主进程的网络读取能力交给页面（file:// 读本地文件、探测内网/云元数据）。
  if (!isAllowedMediaTarget(url)) {
    return { ok: false, status: 403, mime: '', body: new Uint8Array(), error: '媒体地址不受支持' }
  }
  // 入口校验只看字面量，这里再做一次「解析后地址」复检：`127.0.0.1.nip.io`
  // 这类通配 DNS 会把公网域名解析到内网 IP，仅凭字符串判段挡不住（DNS rebinding）。
  if (!(await assertPublicTarget(url))) {
    dlog('[stream] proxy 拒绝(解析后指向内网) url=%s', url.slice(0, 120))
    return { ok: false, status: 403, mime: '', body: new Uint8Array(), error: '媒体地址不受支持' }
  }
  // 显式 manual：默认 follow 会在跳转后落到未复检的目标上，302 → 内网即可绕过
  // 上面所有校验。这里只接受 3xx 之外的最终响应，重定向一律不跟随。
  const resp = await net.fetch(url, { redirect: 'manual' })
  if (resp.status >= 300 && resp.status < 400) {
    dlog('[stream] proxy 拒绝(上游重定向) url=%s status=%s', url.slice(0, 120), resp.status)
    await resp.body?.cancel().catch(() => {})
    return { ok: false, status: 403, mime: '', body: new Uint8Array(), error: '上游重定向' }
  }
  // 体积上限走流式累计（见 readBodyCapped），chunked 响应也不会被全量读入后才判超限
  const body = await readBodyCapped(resp, MAX_PROXY_BYTES)
  if (body === null) {
    dlog('[stream] proxy 拒绝(响应过大) url=%s', url.slice(0, 120))
    return { ok: false, status: 413, mime: '', body: new Uint8Array(), error: '响应过大' }
  }
  const mime = resp.headers.get('content-type') ?? 'application/octet-stream'
  if (resp.ok) coverCachePut(url, mime, body)
  return { ok: resp.ok, status: resp.status, mime, body }
}

/**
 * 取远端封面/媒体：SSRF 校验 + 重定向拦截 + 体积上限 + LRU 缓存 + inflight 去重，
 * 两条消费路径（protocol.handle 的 proxy 分支、musicHost 的 media:fetch IPC）
 * 都必须走这里——校验清单只维护一份，不会漂移。
 *
 * 网络异常（DNS 失败等）会抛出，由调用方的 try/catch 兜底（proxy → 502，
 * media:fetch → status 0 + error）。
 */
export function fetchCoverCapped(url: string): Promise<CoverFetchResult> {
  const hit = coverCache.get(url)
  if (hit) {
    // LRU touch：删了重插，让命中项移到队尾
    coverCache.delete(url)
    coverCache.set(url, hit)
    return Promise.resolve({ ok: true, status: 200, mime: hit.mime, body: hit.body })
  }
  const inflight = coverInflight.get(url)
  if (inflight) return inflight
  const p = doFetchCover(url).finally(() => {
    coverInflight.delete(url)
  })
  coverInflight.set(url, p)
  return p
}

/** 把 Node 的 Readable 适配成 web ReadableStream，供 protocol.handle 返回 */
function toWebStream(stream: NodeJS.ReadableStream): NodeWebReadableStream {
  return Readable.toWeb(stream as Readable) as unknown as NodeWebReadableStream
}

/**
 * 解析 Range 头并返回应回传的区间。
 * bytes=start-end / bytes=start- / bytes=-suffix 三种形态都要认，
 * 缺 Range 或格式非法则返回 null 表示按整文件 200 返回。
 */
function parseRange(header: string | null, size: number): { start: number; end: number } | null {
  if (!header) return null
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!m) return null
  const [, rawStart, rawEnd] = m
  if (rawStart === '' && rawEnd === '') return null

  let start: number
  let end: number
  if (rawStart === '') {
    const suffix = Number(rawEnd)
    if (!Number.isFinite(suffix) || suffix <= 0) return null
    start = Math.max(0, size - suffix)
    end = size - 1
  } else {
    start = Number(rawStart)
    end = rawEnd === '' ? size - 1 : Number(rawEnd)
  }
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null
  if (start >= size || start < 0 || end < start) return null
  return { start, end: Math.min(end, size - 1) }
}

export function registerMediaProtocol(): void {
  protocol.handle(MEDIA_SCHEME, async (req) => {
    // 按 URL 的 host 分派：guaq-media://local 是本地缓存音频，
    // guaq-media://proxy 是远端封面。不要用 query 里的 mode 参数分派——
    // preload 只需拼地址，多一个参数就多一处可能与主进程不同步的约定。
    const { searchParams, hostname } = new URL(req.url)

    try {
      // 本地缓存音频：走流式 + Range，<audio> 才能拖拽进度
      if (hostname === 'local') {
        const path = searchParams.get('path') ?? ''
        const rangeHdr = req.headers.get('Range')
        if (!localAudioAllowed(path)) {
          dlog('[stream] local 拒绝(非法路径) path=%s', path)
          return new Response('', { status: 403 })
        }
        // stat 抛错（ENOENT 等）必须在此就地转成 404，否则会被最外层 catch
        // 统一吞成 502 —— 那个 404 分支将永远不可达，缓存文件缺失被误报成网关错误。
        let st
        try {
          st = await stat(path)
        } catch {
          dlog('[stream] local 文件不存在 path=%s', path)
          return new Response('', { status: 404 })
        }
        if (!st.isFile()) {
          dlog('[stream] local 文件不存在 path=%s', path)
          return new Response('', { status: 404 })
        }

        const size = st.size
        const range = parseRange(rangeHdr, size)
        // 容器按内容嗅探：B 站源落盘的是 AAC/MP4（不是 mp3），mime 必须跟着内容走
        const mime = await sniffAudioMime(path)
        dlog(
          '[stream] local path=%s size=%s range=%s -> status=%s',
          path,
          size,
          rangeHdr ?? '(无)',
          range ? 206 : 200,
        )
        const headers: Record<string, string> = {
          'content-type': mime,
          'accept-ranges': 'bytes',
          'access-control-allow-origin': '*',
          'cache-control': 'no-cache',
        }

        if (range) {
          const stream = createReadStream(path, { start: range.start, end: range.end })
          return new Response(toWebStream(stream), {
            status: 206,
            headers: {
              ...headers,
              'content-length': String(range.end - range.start + 1),
              'content-range': `bytes ${range.start}-${range.end}/${size}`,
            },
          })
        }

        const stream = createReadStream(path)
        return new Response(toWebStream(stream), {
          status: 200,
          headers: { ...headers, 'content-length': String(size) },
        })
      }

      // 自定义背景素材：userData/backgrounds 里的白名单图片/视频。
      // 图片整读返回；视频与 local 音频同理走流式 + Range（<video> 依赖
      // Range 才能高效起播，几十 MB 也不能整读进主进程内存）。
      if (hostname === 'bg') {
        const file = searchParams.get('file') ?? ''
        // 文件名校验复用 bg:import 侧的同一份规则（background.ts 导出），
        // 防目录穿越；目录本身每次现取（dev setPath 时机问题，同 local 分支）
        const info = bgTypeInfo(file)
        if (!bgFilenameAllowed(file) || !info) {
          dlog('[stream] bg 拒绝(非法文件名) file=%s', file.slice(0, 80))
          return new Response('', { status: 403 })
        }
        const path = join(getBackgroundsDir(), file)
        // stat 抛错（ENOENT 等）就地转 404，不能落进外层 catch 被吞成 502
        let st
        try {
          st = await stat(path)
        } catch {
          dlog('[stream] bg 文件不存在 file=%s', file.slice(0, 80))
          return new Response('', { status: 404 })
        }
        if (!st.isFile()) return new Response('', { status: 404 })
        const headers: Record<string, string> = {
          'content-type': info.mime,
          // 亮度采样需要在渲染层把素材画进 canvas 读像素（bgLuma.ts）。
          // 跨源 canvas 必须由响应头放行，否则 getImageData 抛 SecurityError；
          // 不带凭证的 * 足够，且只暴露用户自己导入/内置的背景文件。
          'access-control-allow-origin': '*',
        }

        if (info.type === 'video') {
          const size = st.size
          const range = parseRange(req.headers.get('Range'), size)
          headers['accept-ranges'] = 'bytes'
          if (range) {
            const stream = createReadStream(path, { start: range.start, end: range.end })
            return new Response(toWebStream(stream), {
              status: 206,
              headers: {
                ...headers,
                'content-length': String(range.end - range.start + 1),
                'content-range': `bytes ${range.start}-${range.end}/${size}`,
              },
            })
          }
          const stream = createReadStream(path)
          return new Response(toWebStream(stream), {
            status: 200,
            headers: { ...headers, 'content-length': String(size) },
          })
        }

        // 图片：几 MB 量级整读即可
        const body = await readFile(path)
        return new Response(body, {
          status: 200,
          headers: { ...headers, 'cache-control': 'no-cache' },
        })
      }

      // 远端封面代理：取色需要 CORS 头。
      // 校验（SSRF/重定向/体积）与缓存统一在 fetchCoverCapped 内完成，
      // 与 media:fetch IPC 共用同一套清单（原先两处各自维护，已经漂移出差距）。
      const target = searchParams.get('url') ?? ''
      const r = await fetchCoverCapped(target)
      if (!r.ok) {
        dlog(
          '[stream] proxy 上游不可用 url=%s status=%s err=%s',
          target.slice(0, 120),
          r.status,
          r.error ?? '',
        )
        // 校验类拒绝（403/413）没有可透传的 body，回空体 + 对应状态码
        return new Response('', { status: r.status > 0 ? r.status : 502 })
      }
      return new Response(r.body, {
        status: r.status,
        headers: {
          'content-type': r.mime,
          // 自定义协议默认是不透明源，取色时 img.crossOrigin='anonymous' 的
          // CORS 校验会失败，必须显式放行，否则 getImageData 抛 SecurityError
          'access-control-allow-origin': '*',
          'cache-control': 'public, max-age=86400',
        },
      })
    } catch {
      return new Response('', { status: 502 })
    }
  })
}
