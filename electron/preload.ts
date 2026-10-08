// preload：唯一的主进程桥。只暴露白名单 API，不把 ipcRenderer 本身交出去。
import { contextBridge, ipcRenderer } from 'electron'

export interface MediaPayload {
  ok: boolean
  status: number
  mime: string
  /** 逐字节数组：结构化克隆可安全跨进程传递 Uint8Array */
  body: number[]
  error?: string
}

export interface MusicPayload {
  status: number
  headers: Record<string, string>
  body: number[]
  error?: string
}

/** 音频落地结果。reason 用于区分失败原因，避免前端统一显示「找不到音源」 */
export interface AudioResolvePayload {
  ok: boolean
  /** 本地文件绝对路径，ok 为 true 时有效 */
  path?: string
  reason?: 'preview-only' | 'network' | 'upstream' | 'missing'
  via?: string
  size?: number
  error?: string
}

/** 与主进程 protocol.handle 注册的scheme保持一致 */
const MEDIA_SCHEME = 'guaq-media'

const api = {
  isDesktop: true,
  platform: process.platform,

  /** 音乐接口：与 dev 时 vite 中间件 /api/music 同参数、同返回 */
  music: (params: Record<string, string>): Promise<MusicPayload> => ipcRenderer.invoke('music:request', params),

  /**
   * 取封面二进制。走主进程转发以获得同源 + CORS 头，
   * 否则 canvas 取色会被跨源图片污染。
   */
  fetchMedia: (url: string): Promise<MediaPayload> => ipcRenderer.invoke('media:fetch', url),

  /** 把远端 URL 包成自定义协议地址，供 <img>/<audio> 直接使用 */
  mediaUrl: (url: string): string => `${MEDIA_SCHEME}://proxy?url=${encodeURIComponent(url)}`,

  /**
   * 取源 → 体检 → 下载落地，返回本地文件路径。
   * 由主进程完成校验与写盘，渲染层不接触直链，也不做任何大对象传输。
   */
  resolveAudio: (args: { id: string | number; name: string; artist: string; duration: number; source?: string }): Promise<AudioResolvePayload> =>
    ipcRenderer.invoke('audio:resolve', args),

  /** 把本地缓存音频路径包成可走 Range 的协议地址，供 <audio> 拖拽播放 */
  audioUrl: (path: string): string => `${MEDIA_SCHEME}://local?path=${encodeURIComponent(path)}`,

  minimize: (): Promise<void> => ipcRenderer.invoke('win:minimize'),
  toggleMaximize: (): Promise<boolean> => ipcRenderer.invoke('win:toggle-maximize'),
  close: (): Promise<void> => ipcRenderer.invoke('win:close'),
}

contextBridge.exposeInMainWorld('guaq', api)

export type GuaqApi = typeof api