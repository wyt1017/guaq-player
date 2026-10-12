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
  /** 失败分类。disk 表示本地缓存写入失败（网络正常），与 network 区分开，
      避免界面把「磁盘/权限问题」误报成「网络异常」。 */
  reason?: 'preview-only' | 'network' | 'upstream' | 'missing' | 'disk'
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
  music: (params: Record<string, string>): Promise<MusicPayload> =>
    ipcRenderer.invoke('music:request', params),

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
  resolveAudio: (args: {
    id: string | number
    name: string
    artist: string
    duration: number
    source?: string
  }): Promise<AudioResolvePayload> => ipcRenderer.invoke('audio:resolve', args),

  /** 把本地缓存音频路径包成可走 Range 的协议地址，供 <audio> 拖拽播放 */
  audioUrl: (path: string): string => `${MEDIA_SCHEME}://local?path=${encodeURIComponent(path)}`,

  minimize: (): Promise<void> => ipcRenderer.invoke('win:minimize'),
  toggleMaximize: (): Promise<boolean> => ipcRenderer.invoke('win:toggle-maximize'),
  close: (): Promise<void> => ipcRenderer.invoke('win:close'),

  // ── 桌面歌词浮窗 ──
  /** 开关桌面歌词浮窗（显示/隐藏/创建） */
  lyricToggle: (): void => {
    ipcRenderer.send('lyric:toggle')
  },
  /** 下发一组歌词（上一/当前/下一 + 是否播放）给主进程 → 浮窗 */
  lyricSet: (payload: { prev?: string; line?: string; next?: string; playing: boolean }): void => {
    ipcRenderer.send('lyric:set', payload)
  },
  /** 订阅浮窗歌词数据（仅供浮窗页面自身使用） */
  onLyric: (
    cb: (data: { prev?: string; line?: string; next?: string; playing: boolean }) => void,
  ): void => {
    ipcRenderer.on('lyric:data', (_e, d) => cb(d))
  },

  // ── 桌面歌词：样式偏好（颜色/字号/单双行/锁定） ──
  /** 把歌词偏好推给主进程 → 主进程改内存态并同步浮窗（解锁后可拖动移动） */
  lyricSetPrefs: (prefs: {
    mode: 'single' | 'double'
    fontSize: number
    cur: string
    dim: string
    locked: boolean
  }): void => {
    ipcRenderer.send('lyric:prefs', prefs)
  },
  /** 订阅浮窗样式偏好更新（仅供浮窗页面自身使用，热更 CSS 变量） */
  onLyricPrefs: (
    cb: (prefs: {
      mode: 'single' | 'double'
      fontSize: number
      cur: string
      dim: string
      locked: boolean
    }) => void,
  ): void => {
    ipcRenderer.on('lyric:prefs', (_e, p) => cb(p))
  },
}

contextBridge.exposeInMainWorld('guaq', api)

export type GuaqApi = typeof api
