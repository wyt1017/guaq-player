import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { isIP } from 'node:net'
import { Readable } from 'node:stream'
import type { Plugin } from 'vite'
import type { IncomingMessage, ServerResponse } from 'http'
import { handleMusicRequest, MUSIC_TOKEN, assertPublicTarget } from './server/music'

// 把音乐 API 挂到 Vite dev server 的中间件上，前端统一走同源 /api/music。
// 独立项目没有 Worker 运行环境，因此音源短缓存用进程内 Map + TTL 实现。
function musicApiPlugin(): Plugin {
  return {
    name: 'guaq-music-api',
    configureServer(server) {
      server.middlewares.use('/api/music', async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== 'GET') {
          res.statusCode = 405
          res.end()
          return
        }
        const q = new URL(req.url || '', 'http://localhost').searchParams
        try {
          const resp = await handleMusicRequest(q)
          res.statusCode = resp.status
          resp.headers.forEach((v, k) => res.setHeader(k, v))
          res.end(Buffer.from(await resp.arrayBuffer()))
        } catch (e) {
          res.statusCode = 500
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify({ error: String(e) }))
        }
      })
    },
  }
}

// 音频代理：把跨域 CDN 直链经同源 /api/audio 流式转发。浏览器侧变成同源媒体，
// Web Audio 的 createMediaElementSource 不再因 CORS 把输出归零（Web 端频谱可用）。
// Range 透传保证进度条拖拽；token 校验防止被当公开代理滥用。
/**
 * 把 IPv4-mapped IPv6（`::ffff:` 前缀）还原成点分十进制 IPv4。
 * WHATWG URL 会把 `::ffff:127.0.0.1` 规范化成 `[::ffff:7f00:1]`，剥前缀后
 * `isIP()` 返回 6 而非 4，故需显式还原两段十六进制，否则内网地址被误判为公网。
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
 * 私网 / 本机地址判定（SSRF 防护）。
 * 先用 node:net 的 isIP 规范化再判段：仅做字符串前缀匹配会被 IPv4-mapped IPv6
 * 形态（`::ffff:127.0.0.1` / `::ffff:169.254.169.254`）绕过，误判为公网。
 */
function isPrivateHost(hostname: string): boolean {
  // 与 electron/mediaProtocol.ts 保持一致：先剥方括号（IPv6 字面量）再剥末尾点。
  // WHATWG URL 会保留 `localhost.` 这类 FQDN 绝对形式，不剥尾点会让 `ip === 'localhost'`
  // 与 `endsWith('.localhost')` 都被绕过，内网地址被当成公网放行（SSRF）。
  const ip = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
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
    if (a === 169 && b === 254) return true
    if (a === 100 && b >= 64 && b <= 127) return true
    return false
  }
  if (v === 6) return /^f[cd]/i.test(ip) || /^fe[89ab]/i.test(ip) || ip === '::'
  return false
}

/** 音频代理允许的最大响应体积（与 electron/mediaProtocol.ts 的 MAX_PROXY_BYTES 对齐） */
const MAX_PROXY_BYTES = 8 * 1024 * 1024

/** 只放行公网 http/https 目标 */
function isAllowedProxyTarget(raw: string): boolean {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return false
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
  return !isPrivateHost(u.hostname)
}

function audioProxyPlugin(): Plugin {
  return {
    name: 'guaq-audio-proxy',
    configureServer(server) {
      server.middlewares.use('/api/audio', async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== 'GET') {
          res.statusCode = 405
          res.end()
          return
        }
        const q = new URL(req.url || '', 'http://localhost').searchParams
        const target = q.get('u')
        // 与 electron/mediaProtocol.ts 的封面代理同源策略：只放行公网 http/https，
        // 封住 file:// 读本地文件与内网探测（dev server 同样不该被当跳板）
        if (!target || !isAllowedProxyTarget(target) || q.get('t') !== MUSIC_TOKEN) {
          res.statusCode = 400
          res.end()
          return
        }
        try {
          // 与封面代理一致：入口字面量校验挡不住 `127.0.0.1.nip.io` 这类通配 DNS
          // 解析到内网（DNS rebinding），发起请求前先对解析后的地址复检。
          if (!(await assertPublicTarget(target))) {
            res.statusCode = 403
            res.end()
            return
          }
          const headers: Record<string, string> = { 'User-Agent': 'Mozilla/5.0' }
          const range = req.headers.range
          if (typeof range === 'string') headers.Range = range
          // 显式 manual：默认 follow 会跟随 302 跳到未复检的内网目标，绕过上面所有校验。
          const upstream = await fetch(target, { headers, redirect: 'manual' })
          if (upstream.status >= 300 && upstream.status < 400) {
            res.statusCode = 403
            res.end()
            return
          }
          res.statusCode = upstream.status
          for (const h of ['Content-Type', 'Content-Length', 'Content-Range']) {
            const v = upstream.headers.get(h)
            if (v) res.setHeader(h, v)
          }
          res.setHeader('Accept-Ranges', 'bytes')
          if (upstream.body) {
            // 体积上限：dev 中间件此前直接把上游流 pipe 给响应，超大/无限流会把
            // 内存与连接吃满。这里与主进程 readBodyCapped 对齐，逐块累计、超限即断。
            let total = 0
            const src = Readable.fromWeb(
              upstream.body as unknown as import('node:stream/web').ReadableStream,
            )
            src.on('data', (chunk: Buffer) => {
              total += chunk.length
              if (total > MAX_PROXY_BYTES) {
                res.destroy()
                src.destroy()
              }
            })
            src.pipe(res)
          } else {
            res.end()
          }
        } catch {
          res.statusCode = 502
          res.end()
        }
      })
    },
  }
}

export default defineConfig({
  // base 设为相对路径：产物 index.html 用 ./assets/... 而非 /assets/...，
  // 让 Electron 以 loadFile file:// 方式加载时资源也能正确解析，否则黑屏。
  base: './',
  plugins: [react(), musicApiPlugin(), audioProxyPlugin()],
  server: {
    port: 5180,
    allowedHosts: true,
    watch: {
      // Electron 把 userData/sessionData 重定向到项目内的 .electron-data，
      // 运行时持续写临时文件；不排除会让 chokidar 撞上 EBUSY 并整体崩溃。
      ignored: ['**/.electron-data/**', '**/dist-electron/**', '**/release/**'],
    },
  },
})
