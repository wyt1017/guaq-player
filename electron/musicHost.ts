// 音乐 API 宿主 + 封面代理 IPC。
// DESIGN.md 5.4：接口由主进程持有，dev 与打包走同一条代码路径。
import { ipcMain, net } from 'electron'
import { handleMusicRequest } from '../server/music'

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
      // 只放行 http/https：渲染层传的应始终是远端封面地址，拒绝 file:/自定义
      // 协议等，避免这条代理被当成任意协议（乃至本地文件）的读取入口。
      let protocol = ''
      try {
        protocol = new URL(String(url ?? '')).protocol
      } catch {
        /* 非法地址由下面的协议校验统一拒绝 */
      }
      if (protocol !== 'http:' && protocol !== 'https:') {
        return { ok: false, status: 0, mime: '', body: [], error: '媒体地址不受支持' }
      }
      const resp = await net.fetch(url)
      const buf = new Uint8Array(await resp.arrayBuffer())
      return {
        ok: resp.ok,
        status: resp.status,
        mime: resp.headers.get('content-type') ?? 'application/octet-stream',
        body: Array.from(buf),
      }
    } catch (e) {
      return { ok: false, status: 0, mime: '', body: [], error: String(e) }
    }
  })
}
