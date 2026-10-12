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
import { AUDIO_CACHE_DIR } from './audioCache'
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
  const base = resolvePath(AUDIO_CACHE_DIR)
  const target = resolvePath(path)
  // 防目录穿越：必须严格落在缓存目录内，且不能只靠前缀相似（xx-evil 目录）
  if (target !== base && !target.startsWith(base + sep)) return false
  return extname(target).toLowerCase() === '.mp3'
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

      // 远端封面代理：取色需要 CORS 头
      const target = searchParams.get('url') ?? ''
      const resp = await net.fetch(target)
      const body = await resp.arrayBuffer()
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
