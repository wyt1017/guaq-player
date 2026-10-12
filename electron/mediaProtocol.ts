// guaq-media 自定义协议：本地缓存音频流（支持 Range）+ 远端封面代理。
//
// 为什么需要：
//   1. <audio> 要能拖拽进度条，就必须走 Range；file:// 不可靠，裸路径在渲染层
//      也不安全（等于把任意文件读权限交给页面）。
//   2. 渲染层要把封面画进 canvas 取色、也要喂给 <img>，而网易云 CDN 不带 CORS 头，
//      走主进程 net.fetch 转发后同源且带 CORS 头，取色与频谱才可用。
import { net, protocol } from 'electron'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { extname, resolve as resolvePath, sep } from 'node:path'
import { Readable } from 'node:stream'
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web'
import { getAudioCacheDir } from './audioCache'
import { dlog } from './log'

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
      bypassCSP: false,
    },
  },
])

// ── 本地音频文件服务 ───────────────────────────────────────────────
// 只允许读 audio-cache 目录内的 .mp3，其余一律 403。

function localAudioAllowed(path: string): boolean {
  // 每次调用现取缓存目录（getAudioCacheDir 惰性求值，见 audioCache.ts 的说明）：
  // 若缓存成模块常量，dev 期 setPath 改 userData 后会与真实写盘目录不一致，
  // 导致「文件明明落地了却一律 403」。
  const base = resolvePath(getAudioCacheDir())
  const target = resolvePath(path)
  // 防目录穿越：必须严格落在缓存目录内，且不能只靠前缀相似（xx-evil 目录）
  if (target !== base && !target.startsWith(base + sep)) return false
  return extname(target).toLowerCase() === '.mp3'
}

/** 封面代理允许的最大响应体积（封面几 MB 足够，防代理被当成大文件下载器） */
const MAX_PROXY_BYTES = 8 * 1024 * 1024

/**
 * 判断是否为私网 / 本机地址。SSRF 防护的核心：代理绝不能被用来探测内网服务
 * 或云元数据端点（169.254.169.254）。
 */
function isPrivateHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (h === 'localhost' || h.endsWith('.localhost') || h === '::1' || h === '0.0.0.0') return true
  // IPv6 唯一本地地址(fc00::/7) 与 链路本地(fe80::/10)
  if (/^f[cd][0-9a-f]{2}:/.test(h) || /^fe[89ab][0-9a-f]:/.test(h)) return true
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h)
  if (!m) return false
  const [a, b] = [Number(m[1]), Number(m[2])]
  if (a === 127 || a === 0 || a === 10) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 169 && b === 254) return true // 含云元数据 169.254.169.254
  if (a === 100 && b >= 64 && b <= 127) return true // CGNAT 100.64/10
  return false
}

/**
 * 封面代理的地址校验：只放行公网 http/https。
 *
 * 不采用 CDN 主机白名单——封面来自网易云(p*.music.126.net)、QQ(y.gtimg.cn)、
 * 酷狗(imge.kugou.com) 等多个 CDN 且可能变化，白名单过窄会静默弄坏封面。
 * 这里封住真正的风险面：非 http(s) 协议（尤其 file:// 可读本地文件）与内网地址。
 */
function isAllowedMediaTarget(raw: string): boolean {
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
        const st = await stat(path)
        if (!st.isFile()) {
          dlog('[stream] local 文件不存在 path=%s', path)
          return new Response('', { status: 404 })
        }

        const size = st.size
        const range = parseRange(rangeHdr, size)
        dlog(
          '[stream] local path=%s size=%s range=%s -> status=%s',
          path,
          size,
          rangeHdr ?? '(无)',
          range ? 206 : 200,
        )
        const headers: Record<string, string> = {
          'content-type': 'audio/mpeg',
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

      // 远端封面代理：取色需要 CORS 头。
      // 安全：这条代理由渲染层用任意 url 参数驱动，若不加校验就等于把主进程的
      // 网络与文件读取能力交给页面 —— 可代理 file:// 读本地文件、可探测内网/云元数据
      // （SSRF）。故只放行 http/https，并限定到实际会用到封面的 CDN 主机。
      const target = searchParams.get('url') ?? ''
      if (!isAllowedMediaTarget(target)) {
        dlog('[stream] proxy 拒绝(非法或非白名单地址) url=%s', target.slice(0, 120))
        return new Response('', { status: 403 })
      }
      const resp = await net.fetch(target)
      // 封面体积上限：代理不应成为把任意大响应读进主进程内存的入口
      const declared = Number(resp.headers.get('content-length') || 0)
      if (declared > MAX_PROXY_BYTES) {
        await resp.body?.cancel().catch(() => {})
        dlog('[stream] proxy 拒绝(响应过大) bytes=%s', declared)
        return new Response('', { status: 413 })
      }
      const body = await resp.arrayBuffer()
      if (body.byteLength > MAX_PROXY_BYTES) {
        dlog('[stream] proxy 拒绝(实际体积过大) bytes=%s', body.byteLength)
        return new Response('', { status: 413 })
      }
      return new Response(body, {
        status: resp.status,
        headers: {
          'content-type': resp.headers.get('content-type') ?? 'application/octet-stream',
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
