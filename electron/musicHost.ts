// 音乐 API 宿主 + 封面代理 IPC。
// DESIGN.md 5.4：接口由主进程持有，dev 与打包走同一条代码路径。
import { ipcMain } from 'electron'
import { handleMusicRequest } from '../server/music'
import { fetchCoverCapped } from './mediaProtocol'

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
        // 直接回 Uint8Array，**不要** Array.from 成 number[]。
        // 结构化克隆支持 Uint8Array（按字节复制）；转成 number[] 会把 N 字节
        // 展开成 N 个 JS number（≈8× 常驻），再过一次克隆复制，峰值 8×+。
        // 每日推荐一次要读 6 个榜（每榜上百首），这条路径是高频的。
        // 同项目 media:fetch 早就是这么做的（见下方），此处对齐即可。
        body: new Uint8Array(await resp.arrayBuffer()),
      }
    } catch (e) {
      return { status: 500, headers: {}, body: new Uint8Array(), error: String(e) }
    }
  })

  // ── 封面 /音频代理 ──────────────────────────────────────────────────
  // 渲染层要把封面画进 canvas 取色、也要喂给 <audio>，而网易云 CDN 不带
  // CORS 头。走主进程 net.fetch 转发后，同源且带 CORS 头，取色与频谱都可用。
  ipcMain.handle('media:fetch', async (_e, url: string) => {
    try {
      // 统一走 fetchCoverCapped：与 guaq-media://proxy 共用校验/限流/缓存。
      // 顺带补齐此前缺失的 SSRF 加固——原来这里用默认跟随重定向的 net.fetch，
      // 既没有 redirect:'manual'，也没有「解析后地址」的内网复检（DNS rebinding），
      // 防护弱于协议代理；两处各自维护校验清单必然漂移，现在只剩一处。
      return await fetchCoverCapped(String(url ?? ''))
    } catch (e) {
      return { ok: false, status: 0, mime: '', body: new Uint8Array(), error: String(e) }
    }
  })
}
