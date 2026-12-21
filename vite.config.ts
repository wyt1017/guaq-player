import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { isIP } from 'node:net'
import { Readable, Transform, pipeline } from 'node:stream'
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
    if (a === 169 && b === 254) return true
    if (a === 100 && b >= 64 && b <= 127) return true
    return false
  }
  if (v === 6) return /^f[cd]/i.test(ip) || /^fe[89ab]/i.test(ip) || ip === '::'
  return false
}

/**
 * 音频代理允许的最大响应体积（与 electron/audioCache.ts 的 MAX_AUDIO_BYTES 对齐）。
 *
 * **不能沿用 mediaProtocol.ts 的 `MAX_PROXY_BYTES`(8MB)** —— 那个值是给封面图
 * 设的：封面进内存再画 canvas，必须限死；音频走的是流式转发，本身不驻留内存。
 * 拿 8MB 卡音频的后果是：一首 320kbps、4 分钟的歌约 9.6MB，`<audio>` 全量 GET
 * 请求必然在 8MB 处被掐断，网页端表现为「歌曲播到一半卡死」；而掐断动作本身
 * 又会给上游 undici 请求发 abort，触发下面那条 unhandled 'error' 崩进程。
 */
const AUDIO_MAX_BYTES = 150 * 1024 * 1024

function fmtBytes(n: number): string {
  if (!n) return '0B'
  if (n < 1024) return `${n}B`
  if (n < 1024 * 1024) return `${Math.round(n / 1024)}KB`
  return `${(n / 1024 / 1024).toFixed(1)}MB`
}

/**
 * 「客户端提前断开」的观测聚合器。
 *
 * 为什么必须聚合：`<audio>` 对同一条音源并不是「一个请求读到底」。Chromium 的
 * 媒体加载按需分段——先探一小段、缓冲够了就掐掉当前连接，播放推进/seek/切歌时
 * 再按 Content-Range 发新请求。每一次掐断都会走到 pipeline 的
 * `ERR_STREAM_PREMATURE_CLOSE` 分支，于是一首正常播放的歌就能刷出七八条
 * 「客户端提前断开」，看着像报错。这些**全是正常路径**（见下方 clientGone 注释），
 * 属于该降噪而不该删除的信号：真出问题时还要靠它定位。
 *
 * 做法：窗口内只累计，静默后合并输出一条带计数的汇总，并附最近一次的明细。
 * 分类比单条日志更有诊断价值：
 *   - 已转发 0B —— 探测/预取取消（浏览器拿到响应头就放弃），纯噪声；
 *   - 已转发 >0 —— 播到一半 seek / 切歌 / 关页面（真实的用户动作）；
 *   - 无 Content-Length —— 上游 chunked，Chromium 因拿不到总长而反复重连，
 *     若这类占比高，说明「改总长或改分段」比降噪更值得做。
 */
// 静默多久算「这一簇结束了」；同时给一个上限，避免持续取消时永远不输出
const ABORT_LOG_QUIET_MS = 2000
const ABORT_LOG_HOLD_MS = 5000
const abortTally = {
  count: 0,
  zero: 0,
  last: '',
  since: 0,
  timer: null as NodeJS.Timeout | null,
}

function flushAbortTally(): void {
  if (abortTally.timer) {
    clearTimeout(abortTally.timer)
    abortTally.timer = null
  }
  const { count, zero, last } = abortTally
  abortTally.count = 0
  abortTally.zero = 0
  abortTally.since = 0
  if (!count) return
  console.debug(
    '[dbg] /api/audio 客户端断开 ×%d（探测/预取 %d，播放中途 %d）最近：%s',
    count,
    zero,
    count - zero,
    last,
  )
}

function noteClientAbort(total: number, detail: string): void {
  if (!abortTally.count) abortTally.since = Date.now()
  abortTally.count++
  if (total === 0) abortTally.zero++
  abortTally.last = detail
  // 攒太久就先吐出来，不让「一直有取消」把日志永久扣住
  if (Date.now() - abortTally.since >= ABORT_LOG_HOLD_MS) {
    flushAbortTally()
    return
  }
  if (abortTally.timer) clearTimeout(abortTally.timer)
  const timer = setTimeout(flushAbortTally, ABORT_LOG_QUIET_MS)
  // dev server 退出时不该被这条纯日志用的定时器拖住
  timer.unref?.()
  abortTally.timer = timer
}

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

/**
 * 是否是 B 站的音频 CDN（bilivideo 系列）。
 * Web 预览的 /api/audio 代理要对这类目标补 Referer 并改标 Content-Type，
 * 与桌面端 audioCache.REFERER_RULES / mediaProtocol.sniffAudioMime 保持一致。
 */
const BILI_CDN_HOST = /(^|\.)(bilivideo\.com|bilivideo\.cn|bilibili\.com)$/i

function isBiliCdn(raw: string): boolean {
  try {
    return BILI_CDN_HOST.test(new URL(raw).hostname)
  } catch {
    return false
  }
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
          // B 站音频 CDN 要求 Referer，否则 403。桌面端由 audioCache 的 REFERER_RULES 兑现；
          // Web 预览没有主进程（直链经本代理转发），必须在这里补一份，
          // 否则 dev 下点到 B 站源会一律「播放失败」，看起来像新源坏了。
          if (isBiliCdn(target)) headers.Referer = 'https://www.bilibili.com/'
          const range = req.headers.range
          if (typeof range === 'string') headers.Range = range
          // 客户端提前断开的信号源：拖进度条 seek、切歌、关页面都会让浏览器
          // abort 掉当前这条 /api/audio 请求。不把上游一起掐掉的话，每条被取消的
          // 请求都会把一条 CDN socket 挂到超时，连续切歌几次就会堆出上百条。
          const ctrl = new AbortController()
          let clientGone = false
          res.on('close', () => {
            // 正常结束也会触发 'close'，用 writableEnded 区分（不能只看 close）
            if (res.writableEnded) return
            clientGone = true
            ctrl.abort()
          })
          // 显式 manual：默认 follow 会跟随 302 跳到未复检的内网目标，绕过上面所有校验。
          const upstream = await fetch(target, {
            headers,
            redirect: 'manual',
            signal: ctrl.signal,
          })
          if (upstream.status >= 300 && upstream.status < 400) {
            await upstream.body?.cancel().catch(() => {})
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
          // B 站音轨是 AAC/MP4（`.m4s`），CDN 返回的 Content-Type 是
          // application/octet-stream。浏览器拿到 octet-stream 不会当媒体解码，
          // 必须改标 audio/mp4（桌面端的等价处理见 mediaProtocol 的 sniffAudioMime）。
          const ct = upstream.headers.get('Content-Type')
          if (isBiliCdn(target) && (!ct || /octet-stream/i.test(ct))) {
            res.setHeader('Content-Type', 'audio/mp4')
          }
          if (upstream.body) {
            // 体积上限：逐块累计、超限即断。
            let total = 0
            // 本段声明的长度（206 时是本段长度，200 时是全长）。用于日志归因：
            // 为空说明上游走 chunked，Chromium 拿不到总长会反复重连。
            const declaredLen = Number(upstream.headers.get('content-length')) || 0
            const targetHost = new URL(target).host
            const limiter = new Transform({
              transform(chunk: Buffer, _enc, cb) {
                total += chunk.length
                if (total > AUDIO_MAX_BYTES) cb(new Error('音频响应超过体积上限'))
                else cb(null, chunk)
              },
            })
            // 必须走 pipeline 而不是 `src.pipe(res)`：
            // pipe() **不会**给源流挂 'error' 监听。上游中途断流时（CDN 主动
            // close / 我方 abort），undici 会把错误灌进 Readable.fromWeb 造的
            // Readable 上，没有任何监听者 → 进程级 uncaughtException：
            //   TypeError: terminated  [cause] SocketError: other side closed
            //   code: 'UND_ERR_SOCKET'   ← 整个 dev server 当场退出
            // pipeline 会双向拆链（源错→销毁 res，res 提前关→销毁源）并把错误
            // 交给回调，是这里唯一不需要靠记忆维持不变量接错线的写法。
            pipeline(
              Readable.fromWeb(
                upstream.body as unknown as import('node:stream/web').ReadableStream,
              ),
              limiter,
              res,
              (err) => {
                if (!err) return
                const code = (err as NodeJS.ErrnoException).code
                const detail = `${targetHost} ${
                  typeof range === 'string' ? `Range:${range}` : '无 Range'
                } 已转发 ${fmtBytes(total)}${
                  declaredLen ? `/${fmtBytes(declaredLen)}` : '（上游无 Content-Length）'
                }`
                if (clientGone || code === 'ERR_STREAM_PREMATURE_CLOSE') {
                  // 用户 seek / 切歌导致的中断属正常路径，不该刷错误日志。
                  // 单条打印会在正常播放时刷屏（见 noteClientAbort 注释），故走窗口聚合。
                  noteClientAbort(total, detail)
                  return
                }
                // 超限是我方 limiter 主动掐断，与上游断流的处置完全不同，不能混成一句
                if (total > AUDIO_MAX_BYTES) {
                  console.warn(
                    '[dbg] /api/audio 响应超过体积上限 %s，已截断：%s',
                    fmtBytes(AUDIO_MAX_BYTES),
                    detail,
                  )
                  return
                }
                // 上游断流：pipeline 已销毁 res，浏览器看到的是截断响应，
                // 由 <audio> 的 error 事件走「自动跳过」逻辑，这里不重试也不崩进程。
                console.debug('[dbg] /api/audio 上游流中断：%s（%s）', String(err), detail)
              },
            )
          } else {
            res.end()
          }
        } catch {
          // 走到这里说明 fetch 阶段就失败了；若响应头已发出则只能销毁连接，
          // 否则 setHeader 会抛 ERR_HTTP_HEADERS_SENT 把异常再抖到进程层。
          if (res.headersSent) {
            res.destroy()
          } else {
            res.statusCode = 502
            res.end()
          }
        }
      })
    },
  }
}

// 云开发网关代理（仅 dev 预览用）：网关的 CORS 白名单（Access-Control-Allow-Headers）
// 里没有 x-captcha-token —— 浏览器直连带图形验证码令牌的认证请求会在预检阶段被拦，
// 表现为「网络不可用」。经 dev server 同源转发后不再有跨域预检，请求头原样送达。
// 只放行认证与数据同步两类路径，不是开放代理；桌面端走主进程 fetch，不经过这里。
const CLOUD_GATEWAY = 'https://creepy-rodent-d5gdhwg3ib47fc3e3.api.tcloudbasegateway.com'
const CLOUD_PROXY_HEADERS = [
  'content-type',
  'authorization',
  'x-device-id',
  'x-captcha-token',
  'prefer',
  'accept',
]

function cloudProxyPlugin(): Plugin {
  return {
    name: 'guaq-cloud-proxy',
    configureServer(server) {
      server.middlewares.use('/api/cloud', async (req: IncomingMessage, res: ServerResponse) => {
        const method = (req.method || 'GET').toUpperCase()
        if (!['GET', 'POST', 'PATCH', 'DELETE'].includes(method)) {
          res.statusCode = 405
          res.end()
          return
        }
        const path = req.url || ''
        if (!path.startsWith('/auth/v1/') && !path.startsWith('/v1/rdb/rest/')) {
          res.statusCode = 404
          res.end()
          return
        }
        try {
          const chunks: Buffer[] = []
          for await (const c of req) chunks.push(c as Buffer)
          const body = chunks.length ? Buffer.concat(chunks) : undefined
          const headers: Record<string, string> = {}
          for (const name of CLOUD_PROXY_HEADERS) {
            const v = req.headers[name]
            if (typeof v === 'string') headers[name] = v
          }
          const upstream = await fetch(CLOUD_GATEWAY + path, {
            method,
            headers,
            body: method === 'GET' ? undefined : body,
          })
          res.statusCode = upstream.status
          const ct = upstream.headers.get('content-type')
          if (ct) res.setHeader('content-type', ct)
          res.end(Buffer.from(await upstream.arrayBuffer()))
        } catch {
          res.statusCode = 502
          res.setHeader('content-type', 'application/json')
          res.end(
            JSON.stringify({ error: 'network', error_description: 'cloud gateway unreachable' }),
          )
        }
      })
    },
  }
}

export default defineConfig({
  // base 设为相对路径：产物 index.html 用 ./assets/... 而非 /assets/...，
  // 让 Electron 以 loadFile file:// 方式加载时资源也能正确解析，否则黑屏。
  base: './',
  plugins: [react(), musicApiPlugin(), audioProxyPlugin(), cloudProxyPlugin()],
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
