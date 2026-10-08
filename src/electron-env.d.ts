// 渲染进程可见的桌面桥类型。
// preload 与渲染层分属不同 tsconfig（Node / DOM），故这里手写一份与
// electron/preload.ts 中 api 对象对应的声明，避免跨工程引用。

interface GuaqMediaPayload {
  ok: boolean
  status: number
  mime: string
  /** 逐字节数组：结构化克隆可安全跨进程传递 */
  body: number[]
  error?: string
}

interface GuaqMusicPayload {
  status: number
  headers: Record<string, string>
  body: number[]
  error?: string
}

interface GuaqAudioResolvePayload {
  ok: boolean
  /** 本地文件绝对路径，ok 为 true 时有效 */
  path?: string
  /** 失败分类，供界面区分「只有试听片段」/「网络异常」/「接口异常」 */
  reason?: 'preview-only' | 'network' | 'upstream' | 'missing'
  via?: string
  size?: number
  error?: string
}

interface GuaqApi {
  /** 仅在 Electron 中为 true，Web 预览时 window.guaq 为 undefined */
  isDesktop: true
  platform: string
  /** 音乐接口，参数与返回同 dev 时的 /api/music */
  music: (params: Record<string, string>) => Promise<GuaqMusicPayload>
  /** 取封面二进制，用于 canvas 取色与 <audio> 播放 */
  fetchMedia: (url: string) => Promise<GuaqMediaPayload>
  /** 把远端 URL 包成同源自定义协议地址 */
  mediaUrl: (url: string) => string
  /** 取源 → 体检 → 下载落地，返回本地文件路径 */
  resolveAudio: (args: { id: number | string; name: string; artist: string; duration: number; source?: string }) => Promise<GuaqAudioResolvePayload>
  /** 把本地缓存音频路径包成可走 Range 的协议地址 */
  audioUrl: (path: string) => string
  minimize: () => Promise<void>
  toggleMaximize: () => Promise<boolean>
  close: () => Promise<void>
}

interface Window {
  guaq?: GuaqApi
}