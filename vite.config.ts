import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { Readable } from 'node:stream'
import type { Plugin } from 'vite'
import type { IncomingMessage, ServerResponse } from 'http'
import { handleMusicRequest, MUSIC_TOKEN } from './server/music'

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
        if (!target || !/^https?:\/\//i.test(target) || q.get('t') !== MUSIC_TOKEN) {
          res.statusCode = 400
          res.end()
          return
        }
        try {
          const headers: Record<string, string> = { 'User-Agent': 'Mozilla/5.0' }
          const range = req.headers.range
          if (typeof range === 'string') headers.Range = range
          const upstream = await fetch(target, { headers })
          res.statusCode = upstream.status
          for (const h of ['Content-Type', 'Content-Length', 'Content-Range']) {
            const v = upstream.headers.get(h)
            if (v) res.setHeader(h, v)
          }
          res.setHeader('Accept-Ranges', 'bytes')
          if (upstream.body) {
            Readable.fromWeb(
              upstream.body as unknown as import('node:stream/web').ReadableStream,
            ).pipe(res)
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
