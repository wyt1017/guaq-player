// 渲染进程可见的桌面桥类型。
// preload 与渲染层分属不同 tsconfig（Node / DOM），故这里手写一份与
// electron/preload.ts 中 api 对象对应的声明，避免跨工程引用。

interface GuaqMediaPayload {
  ok: boolean
  status: number
  mime: string
  /** 字节数组：结构化克隆可直接传递 Uint8Array */
  body: Uint8Array
  error?: string
}

interface GuaqMusicPayload {
  status: number
  headers: Record<string, string>
  /** 与 preload 的 MusicPayload.body 一致：Uint8Array（P0 已从 number[] 迁移） */
  body: Uint8Array
  error?: string
}

interface GuaqAudioResolvePayload {
  ok: boolean
  /** 本地文件绝对路径，ok 为 true 时有效 */
  path?: string
  /** 失败分类，供界面区分「只有试听片段」/「网络异常」/「接口异常」/「无音源」/「本地缓存写入失败」 */
  reason?: 'preview-only' | 'network' | 'upstream' | 'missing' | 'disk'
  via?: string
  size?: number
  error?: string
}

/** 桌面歌词浮窗载荷：上一句/当前句/下一句 + 播放状态 */
interface GuaqLyricPayload {
  prev?: string
  line?: string
  next?: string
  playing: boolean
}

/** 桌面歌词样式偏好：颜色/字号/单双行/锁定（解锁后可拖动移动） */
interface GuaqLyricPrefs {
  mode: 'single' | 'double'
  fontSize: number
  cur: string
  dim: string
  locked: boolean
  /** 手动校准偏移（秒）：嵌入 offset 仍不准时，用户整体提前(正)/延后(负)歌词 */
  offset: number
  /** 是否在歌词下方显示译文（服务端 tlyric，外语歌用） */
  showTrans: boolean
}

interface GuaqApi {
  /** 仅在 Electron 中为 true；Web 预览时 window.guaq 整个为 undefined。
      声明为 boolean 而非字面量 true：后者会让渲染层的 `guaq?.isDesktop` 判断
      在类型层面恒真，未来若出现「桌面但非 Electron」形态会骗过类型检查。 */
  isDesktop: boolean
  platform: string
  /** 音乐接口，参数与返回同 dev 时的 /api/music */
  music: (params: Record<string, string>) => Promise<GuaqMusicPayload>
  /** 取封面二进制，用于 canvas 取色与 <audio> 播放 */
  fetchMedia: (url: string) => Promise<GuaqMediaPayload>
  /** 把远端 URL 包成同源自定义协议地址 */
  mediaUrl: (url: string) => string
  /** 取源 → 体检 → 下载落地，返回本地文件路径 */
  resolveAudio: (args: {
    id: number | string
    name: string
    artist: string
    duration: number
    source?: string
    quality?: string
  }) => Promise<GuaqAudioResolvePayload>
  /** 把本地缓存音频路径包成可走 Range 的协议地址 */
  audioUrl: (path: string) => string
  /** 查询音频缓存占用（字节 / 文件数） */
  cacheUsage: () => Promise<{ bytes: number; count: number }>
  /** 释放音频缓存（保留在播曲），返回本次释放量与释放后占用 */
  cacheRelease: () => Promise<{
    released: number
    removed: number
    usage: { bytes: number; count: number }
  }>
  minimize: () => Promise<void>
  toggleMaximize: () => Promise<boolean>
  close: () => Promise<void>
  /** 开关桌面歌词浮窗 */
  lyricToggle: () => void
  /** 下发一组歌词给浮窗 */
  lyricSet: (payload: GuaqLyricPayload) => void
  /** 订阅浮窗歌词数据（仅供浮窗页面自身使用） */
  onLyric: (cb: (data: GuaqLyricPayload) => void) => void
  /** 把歌词偏好推给主进程（颜色/字号/单双行/锁定 → 解锁可拖动移动） */
  lyricSetPrefs: (prefs: GuaqLyricPrefs) => void
  /** 订阅浮窗样式偏好更新（仅供浮窗页面自身使用，热更 CSS 变量） */
  onLyricPrefs: (cb: (prefs: GuaqLyricPrefs) => void) => void
  /** 浮窗自适应尺寸：量出所需宽高后上报（窗口尺寸是 OS 级属性，页面内改不了） */
  lyricResize: (size: { width: number; height: number }) => void
}

interface Window {
  guaq?: GuaqApi
}
