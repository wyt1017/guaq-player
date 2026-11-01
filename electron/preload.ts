// preload：唯一的主进程桥。只暴露白名单 API，不把 ipcRenderer 本身交出去。
import { contextBridge, ipcRenderer } from 'electron'

export interface MediaPayload {
  ok: boolean
  status: number
  mime: string
  /** 字节数组：结构化克隆可直接传递 Uint8Array，免去逐字节 number[] 的 ≈8× 内存膨胀 */
  body: Uint8Array
  error?: string
}

export interface MusicPayload {
  status: number
  headers: Record<string, string>
  /**
   * 响应体字节。必须是 Uint8Array 而不是 number[]：
   * 结构化克隆对 Uint8Array 按字节复制，转成 number[] 会把 N 字节展开成
   * N 个 JS number（≈8× 常驻）后再复制一遍。日推一次读 6 个榜，代价可观。
   */
  body: Uint8Array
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

/** 背景图导入结果。ok=false 且 error 为空表示用户取消了对话框 */
export interface BackgroundImportPayload {
  ok: boolean
  file?: string
  error?: string
}

/** 图库列表项（与主进程 BgListItem 同形）：preset 项来自安装包，不可删除 */
export interface BgListItemPayload {
  file: string
  name: string
  type: 'image' | 'video'
  preset: boolean
}

/** 与主进程 protocol.handle 注册的scheme保持一致 */
const MEDIA_SCHEME = 'guaq-media'

// ── 云账号 / 云同步 ──
// 令牌（access/refresh）**不出主进程**：渲染层只拿得到会话摘要。
// 这样即使渲染层被注入脚本，也偷不到长期凭据。
export interface CloudSessionInfo {
  loggedIn: boolean
  uid?: string
  username?: string
  /** 毫秒时间戳，可用于提示「登录即将过期」 */
  expiresAt?: number
}

/** 云调用统一结果：失败时 error 已是可直接展示的中文 */
export interface CloudResultPayload<T = unknown> {
  ok: boolean
  status: number
  data?: T
  error?: string
  code?: string
}

/** 一天的聚合（与 Postgres guaq_daily 同形） */
export interface CloudDailyRow {
  day: string
  seconds: number
  plays: number
  songs: number
  hours: number[]
  /** 当天播放最多的前 10 首（后台「今日最常听」用） */
  topSongs?: Array<{ key?: string; name: string; artist?: string; plays: number; seconds?: number }>
}

/** 资料行可变字段（只传变化的部分） */
export interface CloudProfilePatch {
  nickname?: string
  favoritesCount?: number
  playlistsCount?: number
}

/** 换设备拉回的云端数据 */
export interface CloudPullPayload {
  profile: { nickname?: string; created_at?: string; last_active_at?: string } | null
  daily: Array<CloudDailyRow & { updated_at?: string }>
  blob: { favorites?: unknown; playlists?: unknown; prefs?: unknown; updated_at?: string } | null
}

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
    quality?: string
  }): Promise<AudioResolvePayload> => ipcRenderer.invoke('audio:resolve', args),

  /** 把本地缓存音频路径包成可走 Range 的协议地址，供 <audio> 拖拽播放 */
  audioUrl: (path: string): string => `${MEDIA_SCHEME}://local?path=${encodeURIComponent(path)}`,

  /**
   * 查询音频缓存占用（字节 / 文件数）。Web 预览无主进程，调用方需自行降级。
   */
  cacheUsage: (): Promise<{ bytes: number; count: number }> => ipcRenderer.invoke('cache:usage'),

  /**
   * 释放音频缓存：清空 audio-cache，但跳过当前在播曲（避免播放中断）。
   * 返回本次释放的字节数/文件数，以及释放后的最新占用。
   */
  cacheRelease: (): Promise<{
    released: number
    removed: number
    usage: { bytes: number; count: number }
  }> => ipcRenderer.invoke('cache:release'),

  minimize: (): Promise<void> => ipcRenderer.invoke('win:minimize'),
  toggleMaximize: (): Promise<boolean> => ipcRenderer.invoke('win:toggle-maximize'),
  close: (): Promise<void> => ipcRenderer.invoke('win:close'),

  // ── 自定义背景（图片/视频图库） ──
  /** 图库列表：内置预设 + 用户自加（打开自定义面板时拉取） */
  listBackgrounds: (): Promise<BgListItemPayload[]> => ipcRenderer.invoke('bg:list'),
  /**
   * 弹出系统文件对话框选一张图/一段视频，拷进 userData/backgrounds 后返回纯文件名。
   * previous：当前正在用的旧背景文件名，导入成功后由主进程顺手删掉，
   * 避免旧文件在磁盘上无限累积。
   */
  importBackground: (previous?: string): Promise<BackgroundImportPayload> =>
    ipcRenderer.invoke('bg:import', previous),
  /** 删除背景文件（「恢复默认」或图库删项用） */
  removeBackground: (file: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('bg:remove', file),
  /** 把背景素材文件名包成自定义协议地址，供 <img>/<video> 直接使用 */
  bgUrl: (file: string): string => `${MEDIA_SCHEME}://bg?file=${encodeURIComponent(file)}`,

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
  /**
   * 浮窗自适应尺寸：浮窗页面量出「刚好放下当前歌词」的宽高后上报。
   * 必须走 IPC —— 窗口尺寸是 OS 级属性，页面内无论怎么改 CSS 都改不动它。
   */
  lyricResize: (size: { width: number; height: number }): void => {
    ipcRenderer.send('lyric:resize', size)
  },

  // ── 云账号 / 云同步 ────────────────────────────────────────────────
  // 全部请求由主进程发出：生产包是 file://，渲染层没有域名，
  // 云开发的安全来源校验会直接拒；主进程 fetch 不受同源策略约束。
  cloud: {
    /** 当前登录态（不含令牌） */
    session: (): Promise<CloudSessionInfo> => ipcRenderer.invoke('cloud:session'),

    /** 发邮箱验证码（60 秒一次、同 IP 每小时 10 次） */
    sendCode: (
      email: string,
    ): Promise<{
      ok: boolean
      verificationId?: string
      expiresIn?: number
      /** true = 该邮箱已注册，应引导直接登录 */
      isUser?: boolean
      error?: string
      code?: string
    }> => ipcRenderer.invoke('cloud:send-code', email),

    /** 校验验证码，换一次性 verification_token（600 秒） */
    verifyCode: (
      verificationId: string,
      code: string,
    ): Promise<{ ok: boolean; verificationToken?: string; error?: string; code?: string }> =>
      ipcRenderer.invoke('cloud:verify-code', verificationId, code),

    /** 注册并登录（邮箱只在这一步用到） */
    signUp: (args: {
      email: string
      verificationToken: string
      username: string
      password: string
    }): Promise<{ ok: boolean; session?: CloudSessionInfo; error?: string; code?: string }> =>
      ipcRenderer.invoke('cloud:sign-up', args),

    /** 用户名密码登录（日常入口，不发邮件） */
    signIn: (args: {
      username: string
      password: string
    }): Promise<{ ok: boolean; session?: CloudSessionInfo; error?: string; code?: string }> =>
      ipcRenderer.invoke('cloud:sign-in', args),

    /** 登出：本地清会话即生效 */
    signOut: (): Promise<{ ok: boolean }> => ipcRenderer.invoke('cloud:sign-out'),

    /** 上报某天累计值（幂等覆盖，重复上报不会翻倍） */
    pushDaily: (row: CloudDailyRow): Promise<CloudResultPayload> =>
      ipcRenderer.invoke('cloud:push-daily', row),

    /** 备份收藏/歌单/偏好 */
    pushBlob: (blob: {
      favorites?: unknown
      playlists?: unknown
      prefs?: unknown
    }): Promise<CloudResultPayload> => ipcRenderer.invoke('cloud:push-blob', blob),

    /** 更新昵称 / 收藏数 / 歌单数（只传变化的字段） */
    pushProfile: (patch: CloudProfilePatch): Promise<CloudResultPayload> =>
      ipcRenderer.invoke('cloud:push-profile', patch),

    /** 拉云端数据（换设备恢复；隔离由数据库 RLS 保证） */
    pull: (): Promise<CloudResultPayload<CloudPullPayload>> => ipcRenderer.invoke('cloud:pull'),

    /**
     * 历史回填：把本地已有的每一天批量推到云端。
     * 日常上报只传「今天」，不主动回填的话，登录前的历史永远不会上云。
     */
    backfill: (rows: CloudDailyRow[]): Promise<CloudResultPayload<{ uploaded: number }>> =>
      ipcRenderer.invoke('cloud:backfill', rows),

    /**
     * 注销：删除云端属于当前用户的全部业务数据（听歌记录 / 收藏备份 / 资料）。
     * 不会删除认证账号本身 —— 平台没有开放该 HTTP 接口。
     */
    purge: (): Promise<CloudResultPayload<{ tables: string[] }>> =>
      ipcRenderer.invoke('cloud:purge'),

    /**
     * 订阅「会话已失效」（令牌过期且刷新失败、被后台踢下线等）。
     * 主进程清会话时立刻推送，渲染层据此切回未登录数据仓并回到登录页 ——
     * 没有这条通道，界面会停在「显示已登录但什么都做不了」的死状态。
     */
    onSignedOut: (cb: (reason: string) => void): void => {
      ipcRenderer.on('cloud:signed-out', (_e, reason) => cb(String(reason ?? '')))
    },
  },
}

contextBridge.exposeInMainWorld('guaq', api)

export type GuaqApi = typeof api
