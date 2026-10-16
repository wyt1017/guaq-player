// 音乐 API 宿主 + 封面代理 IPC。
// DESIGN.md 5.4：接口由主进程持有，dev 与打包走同一条代码路径。
import { ipcMain, net } from 'electron'
import { handleMusicRequest } from '../server/music'
import { isAllowedMediaTarget, MAX_PROXY_BYTES, readBodyCapped } from './mediaProtocol'

export function registerMusicHostIpc(): void {
  // ── 音乐 API 宿主 ──────────────────────────────────────────────────
  // 参数用普通对象传递（不走 URLSearchParams），结构化克隆即可跨进程。
  ipcMain.handle('music:request', async (_e, params: Record<string, string>) => {
    try {
      const q = new URLSearchParams()
      for (const [k, v] of Object.entries(params ?? {})) q.set(k, String(v))
      const resp = await handleMusicRequest(q)
      return {
        status: resp.status,
        headers: Object.fromEntries(resp.headers.entries()),
        body: Array.from(new Uint8Array(await resp.arrayBuffer())),
      }
    } catch (e) {
      return { status: 500, headers: {}, body: [], error: String(e) }
    }
  })

  // ── 封面 /音频代理 ──────────────────────────────────────────────────
  // 渲染层要把封面画进 canvas 取色、也要喂给 <audio>，而网易云 CDN 不带
  // CORS 头。走主进程 net.fetch 转发后，同源且带 CORS 头，取色与频谱都可用。
  ipcMain.handle('media:fetch', async (_e, url: string) => {
    try {
      // 复用 mediaProtocol 的代理地址策略：只放行公网 http/https，拒绝 file:/自定义
      // 协议、内网地址与 IPv4-mapped IPv6（SSRF）。渲染层传的 cover 来自上游响应，
      // 不能信任，缺了这道校验就等于把主进程的网络读取能力交给页面。
      if (!isAllowedMediaTarget(String(url ?? ''))) {
        return { ok: false, status: 0, mime: '', body: new Uint8Array(), error: '媒体地址不受支持' }
      }
      const resp = await net.fetch(url)
      // 与协议代理一致施加体积上限，并按块累计（chunked 响应不会被全量读入内存）。
      const buf = await readBodyCapped(resp, MAX_PROXY_BYTES)
      if (buf === null) {
        return { ok: false, status: 413, mime: '', body: new Uint8Array(), error: '响应过大' }
      }
      // 直接返回 Uint8Array 而非 number[]：结构化克隆支持 Uint8Array，
      // 逐字节数组会把 N 字节扩成 N 个 JS number（≈8× 内存）后再复制一遍。
      return {
        ok: resp.ok,
        status: resp.status,
        mime: resp.headers.get('content-type') ?? 'application/octet-stream',
        body: buf,
      }
    } catch (e) {
      return { ok: false, status: 0, mime: '', body: new Uint8Array(), error: String(e) }
    }
  })
}
