#!/usr/bin/env node
/**
 * 数据后台的本地静态服务（零依赖）。
 *
 * 为什么必须有它：云开发网关对 `Origin: null` 直接返回 403，
 * 所以 admin.html **不能双击用 file:// 打开**。起一个 127.0.0.1 的本地服务后，
 * Origin 变成 http://127.0.0.1:<port>，网关会放行（实测任意本地端口都允许）。
 *
 * 为什么只绑 127.0.0.1：这个页面持有环境 API Key（最高权限凭据）。
 * 绑 0.0.0.0 等于把它挂在局域网上给所有人看。
 */
import { exec } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, extname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'

const DIR = dirname(fileURLToPath(import.meta.url))
const PORT = Number(process.env.GUAQ_ADMIN_PORT) || 8788
const HOST = '127.0.0.1'

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${HOST}:${PORT}`)
    const pathname = url.pathname === '/' ? '/admin.html' : url.pathname
    // 只允许取本目录内的文件：normalize 之后仍要复查前缀，
    // 否则 ../../ 可以读到项目里的 .env.local（含 API Key）
    const target = join(DIR, normalize(decodeURIComponent(pathname)).replace(/^[/\\]+/, ''))
    if (!target.startsWith(DIR)) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('Forbidden')
      return
    }
    const buf = await readFile(target)
    res.writeHead(200, {
      'content-type': MIME[extname(target)] || 'application/octet-stream',
      // 本地工具页面，禁用缓存以免改完 HTML 看不到效果
      'cache-control': 'no-store',
    })
    res.end(buf)
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('Not found')
  }
})

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error(`端口 ${PORT} 已被占用。换一个端口：set GUAQ_ADMIN_PORT=8790 && node tools/serve-admin.mjs`)
    console.error(`若占用的就是上一次的后台，直接打开 http://${HOST}:${PORT}/ 即可。`)
    process.exit(1)
  }
  throw e
})

server.listen(PORT, HOST, () => {
  const url = `http://${HOST}:${PORT}/`
  console.log('')
  console.log('  GUAQ 数据后台已启动')
  console.log(`  ${url}`)
  console.log('')
  console.log('  浏览器没自动打开的话，手动复制上面这个地址。')
  console.log('  关闭这个窗口即停止服务（数据仍在云端，不受影响）。')
  console.log('')
  exec(`start "" "${url}"`, () => {
    /* 非 Windows 或没有默认浏览器时忽略即可 */
  })
})
