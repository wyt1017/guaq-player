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

/** 背景图导入结果：ok=false 且无 error 表示用户取消 */
interface GuaqBackgroundImportPayload {
  ok: boolean
  file?: string
  error?: string
}

/** 图库列表项：preset 项来自安装包，不可删除 */
interface GuaqBgListItem {
  file: string
  name: string
  type: 'image' | 'video'
  preset: boolean
}

// ── 云账号 / 云同步 ──
// 注意：这里**没有** accessToken / refreshToken。令牌只存在于主进程，
// 渲染层拿到的永远是会话摘要；即使渲染层被注入脚本也偷不到长期凭据。
interface GuaqCloudSessionInfo {
  loggedIn: boolean
  uid?: string
  username?: string
  /** 毫秒时间戳 */
  expiresAt?: number
}

/** 一天的聚合（与 Postgres guaq_daily 同形） */
interface GuaqCloudDailyRow {
  day: string
  seconds: number
  plays: number
  songs: number
  hours: number[]
  /** 当天播放最多的前 10 首 */
  topSongs?: Array<{
    key?: string
    name: string
    artist?: string
    plays: number
    seconds?: number
  }>
}

/** 资料行可变字段（只传变化的部分） */
interface GuaqCloudProfilePatch {
  nickname?: string
  favoritesCount?: number
  playlistsCount?: number
}

/** 云调用统一结果：失败时 error 已是可直接展示的中文 */
interface GuaqCloudResult<T = unknown> {
  ok: boolean
  status: number
  data?: T
  error?: string
  code?: string
}

/** 换设备拉回的云端数据 */
interface GuaqCloudPull {
  profile: { nickname?: string; created_at?: string; last_active_at?: string } | null
  daily: Array<GuaqCloudDailyRow & { updated_at?: string }>
  blob: { favorites?: unknown; playlists?: unknown; prefs?: unknown; updated_at?: string } | null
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
  /** 图库列表：内置预设 + 用户自加 */
  listBackgrounds: () => Promise<GuaqBgListItem[]>
  /** 弹文件对话框选背景图/视频，拷入 userData 后返回纯文件名 */
  importBackground: (previous?: string) => Promise<GuaqBackgroundImportPayload>
  /** 删除背景文件（「恢复默认」用） */
  removeBackground: (file: string) => Promise<{ ok: boolean }>
  /** 把背景图文件名包成自定义协议地址 */
  bgUrl: (file: string) => string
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

  /**
   * 云账号 / 云同步。
   * Web 预览（无主进程）时整个 guaq 都是 undefined，调用方需自行降级为纯本地。
   */
  cloud: {
    /** 当前登录态（不含令牌） */
    session: () => Promise<GuaqCloudSessionInfo>
    /** 发邮箱验证码；isUser=true 表示该邮箱已注册 */
    sendCode: (email: string) => Promise<{
      ok: boolean
      verificationId?: string
      expiresIn?: number
      isUser?: boolean
      error?: string
      code?: string
    }>
    /** 校验验证码，换一次性 token（600 秒） */
    verifyCode: (
      verificationId: string,
      code: string,
    ) => Promise<{ ok: boolean; verificationToken?: string; error?: string; code?: string }>
    /** 注册并登录（邮箱只在这一步用到） */
    signUp: (args: {
      email: string
      verificationToken: string
      username: string
      password: string
    }) => Promise<{ ok: boolean; session?: GuaqCloudSessionInfo; error?: string; code?: string }>
    /** 用户名密码登录（日常入口，不发邮件） */
    signIn: (args: {
      username: string
      password: string
    }) => Promise<{ ok: boolean; session?: GuaqCloudSessionInfo; error?: string; code?: string }>
    /** 登出 */
    signOut: () => Promise<{ ok: boolean }>
    /** 上报某天累计值（幂等覆盖） */
    pushDaily: (row: GuaqCloudDailyRow) => Promise<GuaqCloudResult>
    /** 备份收藏/歌单/偏好 */
    pushBlob: (blob: {
      favorites?: unknown
      playlists?: unknown
      prefs?: unknown
    }) => Promise<GuaqCloudResult>
    /** 更新昵称 / 收藏数 / 歌单数（只传变化的字段） */
    pushProfile: (patch: GuaqCloudProfilePatch) => Promise<GuaqCloudResult>
    /** 拉云端数据（换设备恢复） */
    pull: () => Promise<GuaqCloudResult<GuaqCloudPull>>
    /** 历史回填：把本地已有的每一天批量推到云端 */
    backfill: (rows: GuaqCloudDailyRow[]) => Promise<GuaqCloudResult<{ uploaded: number }>>
    /** 注销：删除云端属于当前用户的全部业务数据（不含认证账号） */
    purge: () => Promise<GuaqCloudResult<{ tables: string[] }>>
    /**
     * 订阅「会话已失效」。主进程清会话时推送，渲染层据此切回未登录数据仓。
     * 注意：这是单向订阅，没有取消订阅的返回值（页面重载即自然解绑）。
     */
    onSignedOut: (cb: (reason: string) => void) => void
  }
}

interface Window {
  guaq?: GuaqApi
}
