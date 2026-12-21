// preload：唯一的主进程桥。只暴露白名单 API，不把 ipcRenderer 本身交出去。
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'

/** 托盘菜单能发出的播放控制命令 */
type TrayCommand = 'play-pause' | 'next' | 'prev'

/** 任务栏快捷播控：主窗 → 小窗的展示数据 */
export interface MiniTaskbarPayload {
  title: string
  artist: string
  cover: string
  playing: boolean
  liked: boolean
}

/** 任务栏快捷播控：小窗 → 主窗的播放指令 */
export type MiniTaskbarCommand = 'prev' | 'next' | 'toggle' | 'like'

/** 任务栏快捷播控形态 */
export type MiniTaskbarMode = 'docked' | 'free'

/** 任务栏快捷播控主题（取自任务栏深浅色） */
export type MiniTaskbarTheme = 'dark' | 'light'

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
  /** true = 本次为标准音质起播，高品质版本正在后台落盘（就绪后自动切源） */
  degraded?: boolean
}

/** 高品质后台落盘完成：通知渲染层当前曲可以在不中断播放的前提下切源 */
export interface AudioHqReadyPayload {
  /** 平台 id（与 resolveAudio 入参同形，字符串化后跨 IPC） */
  id: string
  /** 平台来源，必须与当前曲身份一起匹配，避免同 id 跨平台串歌 */
  source: string
  quality: 'high' | 'lossless'
  /** 已包成 guaq-media://local 的可播放地址，不把本地路径暴露给页面 */
  url: string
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
  /** 注册时填的邮箱（升级前建立的会话没有该字段） */
  email?: string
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

/**
 * 版本清单（与静态站点 version.json 同形）。
 * 这里只是搬运：合法性（https、版本号形态、字段类型）全部在主进程的
 * electron/version.ts 里判定，渲染层拿到的已经是校验过的版本。
 */
export interface UpdateManifestPayload {
  version: string
  notes: string
  url: string
  mirror: string
  publishedAt: string
  force: boolean
}

export interface UpdateCheckPayload {
  /** 当前运行版本（app.getVersion()），横幅要显示「从 x 升到 y」 */
  current: string
  latest: UpdateManifestPayload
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
   * 订阅「当前曲的高品质版本已在后台落盘完成」。
   *
   * 主进程只发 id/source/quality/path；这里立刻把 path 包成 guaq-media 地址，
   * 页面拿不到本地绝对路径。返回取消订阅函数，供 StrictMode / 热更新清理。
   */
  onAudioHqReady: (cb: (payload: AudioHqReadyPayload) => void): (() => void) => {
    const handler = (
      _e: IpcRendererEvent,
      p: { id?: unknown; source?: unknown; quality?: unknown; path?: unknown } | null,
    ): void => {
      if (!p || typeof p.path !== 'string' || !p.path) return
      cb({
        id: String(p.id ?? ''),
        source: String(p.source ?? 'netease'),
        quality: p.quality === 'lossless' ? 'lossless' : 'high',
        url: `${MEDIA_SCHEME}://local?path=${encodeURIComponent(p.path)}`,
      })
    }
    ipcRenderer.on('audio:hq-ready', handler)
    return () => {
      ipcRenderer.removeListener('audio:hq-ready', handler)
    }
  },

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

  // ── 系统托盘 ──
  /** 更新托盘菜单和 tooltip 的播放状态（切歌/暂停时调用） */
  trayUpdate: (payload: { title: string; artist: string; playing: boolean }): void => {
    ipcRenderer.send('tray:update', payload)
  },
  /**
   * 订阅托盘菜单命令（上一首/暂停继续/下一首），返回取消订阅函数。
   *
   * 必须真的返回 removeListener：渲染层的 effect 拿它做清理。
   * 不返回的话，StrictMode 双挂载（开发期）会留下两个监听器 ——
   * 点「暂停/继续」执行两次互相抵消（表现为点了没反应），「下一首」跳两首。
   */
  onTrayCommand: (cb: (cmd: TrayCommand) => void): (() => void) => {
    const handler = (_e: IpcRendererEvent, cmd: TrayCommand): void => cb(cmd)
    ipcRenderer.on('tray:command', handler)
    return () => {
      ipcRenderer.removeListener('tray:command', handler)
    }
  },

  // ── 任务栏快捷播控 ──
  // 小窗是主进程内联的 HTML（非 dist 页面），复用同一份 preload。
  // 拖拽与悬停由主进程轮询原生光标驱动，渲染层不参与——WS_EX_NOACTIVATE 的窗口
  // 拿不到可靠的 pointer capture / :hover，交给页面做必然抖动。
  // 歌词行整份下发一次，进度只下发时钟锚点，小窗自行插值到帧级。
  mini: {
    /** 主窗 → 小窗：推送歌名/歌手/封面/播放与收藏态（不含歌词与进度） */
    update: (payload: MiniTaskbarPayload): void => {
      ipcRenderer.send('mini:update', payload)
    },
    /** 小窗订阅展示数据（返回取消订阅函数，供 StrictMode 清理） */
    onUpdate: (cb: (payload: MiniTaskbarPayload) => void): (() => void) => {
      const handler = (_e: IpcRendererEvent, d: MiniTaskbarPayload): void => cb(d)
      ipcRenderer.on('mini:update', handler)
      return () => {
        ipcRenderer.removeListener('mini:update', handler)
      }
    },
    /** 小窗 → 主窗：上一首/下一首/暂停继续/收藏 */
    command: (cmd: MiniTaskbarCommand): void => {
      ipcRenderer.send('mini:command', cmd)
    },
    /** 主窗订阅小窗发来的播放指令 */
    onCommand: (cb: (cmd: MiniTaskbarCommand) => void): (() => void) => {
      const handler = (_e: IpcRendererEvent, cmd: MiniTaskbarCommand): void => cb(cmd)
      ipcRenderer.on('mini:command', handler)
      return () => {
        ipcRenderer.removeListener('mini:command', handler)
      }
    },
    /**
     * 下发整份歌词行（切歌/歌词就绪时一次）。
     * 小窗自己按播放时钟选行，避免主窗每 250ms 推一次字符串。
     */
    setLyrics: (payload: { lines: Array<{ time: number; text: string }> }): void => {
      ipcRenderer.send('mini:lyrics', payload)
    },
    /** 小窗订阅歌词行 */
    onLyrics: (
      cb: (data: { lines: Array<{ time: number; text: string }> }) => void,
    ): (() => void) => {
      const handler = (
        _e: IpcRendererEvent,
        d: { lines: Array<{ time: number; text: string }> },
      ): void => cb(d)
      ipcRenderer.on('mini:lyrics', handler)
      return () => {
        ipcRenderer.removeListener('mini:lyrics', handler)
      }
    },
    /**
     * 下发播放时钟锚点（进度 + 播放态 + 歌词偏移）。
     * 小窗用 Date.now() 自行插值到帧级，口径与桌面歌词一致。
     */
    setClock: (payload: {
      position: number
      playing: boolean
      loading: boolean
      offset: number
    }): void => {
      ipcRenderer.send('mini:clock', payload)
    },
    /** 小窗订阅播放时钟 */
    onClock: (
      cb: (data: { position: number; playing: boolean; loading: boolean; offset: number }) => void,
    ): (() => void) => {
      const handler = (
        _e: IpcRendererEvent,
        d: { position: number; playing: boolean; loading: boolean; offset: number },
      ): void => cb(d)
      ipcRenderer.on('mini:clock', handler)
      return () => {
        ipcRenderer.removeListener('mini:clock', handler)
      }
    },
    /** 小窗订阅形态变化（停靠 / 自由） */
    onMode: (cb: (mode: MiniTaskbarMode) => void): (() => void) => {
      const handler = (_e: IpcRendererEvent, m: MiniTaskbarMode): void => cb(m)
      ipcRenderer.on('mini:mode', handler)
      return () => {
        ipcRenderer.removeListener('mini:mode', handler)
      }
    },
    /** 小窗订阅任务栏主题（深/浅） */
    onTheme: (cb: (theme: MiniTaskbarTheme) => void): (() => void) => {
      const handler = (_e: IpcRendererEvent, t: MiniTaskbarTheme): void => cb(t)
      ipcRenderer.on('mini:theme', handler)
      return () => {
        ipcRenderer.removeListener('mini:theme', handler)
      }
    },
    /**
     * 小窗订阅悬停态。由主进程轮询原生光标下发——
     * NOACTIVATE + transparent 窗口的 CSS :hover 不可靠。
     */
    onHover: (cb: (data: { hover: boolean; inDragRegion: boolean }) => void): (() => void) => {
      const handler = (_e: IpcRendererEvent, d: { hover: boolean; inDragRegion: boolean }): void =>
        cb(d)
      ipcRenderer.on('mini:hover', handler)
      return () => {
        ipcRenderer.removeListener('mini:hover', handler)
      }
    },
    /** 小窗订阅宽度档位（1=248 / 2=388，决定信息区与播控按钮的排布） */
    onVariant: (cb: (variant: number) => void): (() => void) => {
      const handler = (_e: IpcRendererEvent, v: number): void => cb(v)
      ipcRenderer.on('mini:variant', handler)
      return () => {
        ipcRenderer.removeListener('mini:variant', handler)
      }
    },
    /** 单击封面：显示并聚焦主窗（不中断播放） */
    openMain: (): void => {
      ipcRenderer.send('mini:open-main')
    },
    /**
     * 关闭快捷播控：语义是**停用整个功能**并记住偏好（与汽水一致），
     * 不是临时隐藏；托盘菜单可再次开启。
     */
    close: (): void => {
      ipcRenderer.send('mini:close')
    },
    /** 设置页：读取任务栏快捷播控是否启用（看偏好，不看窗口此刻可见性） */
    getEnabled: (): Promise<boolean> => ipcRenderer.invoke('mini:get-enabled'),
    /** 设置页：启用/停用整个功能（内部落偏好并同步托盘） */
    setEnabled: (enabled: boolean): Promise<boolean> =>
      ipcRenderer.invoke('mini:set-enabled', enabled),
    /** 订阅启用态变化（托盘、小窗 ✕ → 设置页开关） */
    onEnabled: (cb: (enabled: boolean) => void): (() => void) => {
      const handler = (_e: IpcRendererEvent, enabled: boolean): void => cb(enabled)
      ipcRenderer.on('mini:enabled', handler)
      return () => {
        ipcRenderer.removeListener('mini:enabled', handler)
      }
    },
  },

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
  /** 设置页：查询浮窗是否可见 */
  lyricGetVisible: (): Promise<boolean> => ipcRenderer.invoke('lyric:get-visible'),
  /** 设置页：显式显示/隐藏浮窗，返回落地后的真实状态 */
  lyricSetVisible: (open: boolean): Promise<boolean> =>
    ipcRenderer.invoke('lyric:set-visible', open),
  /** 订阅浮窗可见性（L / Ctrl+Shift+L / 播放页按钮 → 设置页开关） */
  onLyricVisible: (cb: (visible: boolean) => void): (() => void) => {
    const handler = (_e: IpcRendererEvent, visible: boolean): void => cb(visible)
    ipcRenderer.on('lyric:visible', handler)
    return () => {
      ipcRenderer.removeListener('lyric:visible', handler)
    }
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

    /**
     * 发邮箱验证码（60 秒一次、同 IP 每小时 10 次）；captchaToken 来自 verifyCaptcha。
     * target：'ANY' 注册场景；'USER' 找回密码场景（只给已注册邮箱发）
     */
    sendCode: (
      email: string,
      captchaToken?: string,
      target?: 'ANY' | 'USER',
    ): Promise<{
      ok: boolean
      verificationId?: string
      expiresIn?: number
      /** true = 该邮箱已注册，应引导直接登录 */
      isUser?: boolean
      error?: string
      code?: string
    }> => ipcRenderer.invoke('cloud:send-code', email, captchaToken ?? '', target ?? 'ANY'),

    /** 校验验证码，换一次性 verification_token（600 秒） */
    verifyCode: (
      verificationId: string,
      code: string,
      captchaToken?: string,
    ): Promise<{ ok: boolean; verificationToken?: string; error?: string; code?: string }> =>
      ipcRenderer.invoke('cloud:verify-code', verificationId, code, captchaToken ?? ''),

    /** 取一张图形验证码（data:image/gif;base64,…）；平台返回 captcha_required 或注册前主动验证时用 */
    getCaptcha: (): Promise<{
      ok: boolean
      image?: string
      token?: string
      expiresIn?: number
      error?: string
      code?: string
    }> => ipcRenderer.invoke('cloud:captcha-get'),

    /** 校验图形验证码，换 captcha_token（默认 300 秒，供 x-captcha-token 使用） */
    verifyCaptcha: (
      token: string,
      key: string,
    ): Promise<{
      ok: boolean
      captchaToken?: string
      expiresIn?: number
      error?: string
      code?: string
    }> => ipcRenderer.invoke('cloud:captcha-verify', token, key),

    /** 注册并登录（邮箱只在这一步用到）；captchaToken 仅在平台要求人机验证时需要 */
    signUp: (args: {
      email: string
      verificationToken: string
      username: string
      password: string
      captchaToken?: string
    }): Promise<{ ok: boolean; session?: CloudSessionInfo; error?: string; code?: string }> =>
      ipcRenderer.invoke('cloud:sign-up', args),

    /** 用户名密码登录（日常入口，不发邮件）；captchaToken 仅在平台要求人机验证时需要 */
    signIn: (args: {
      username: string
      password: string
      captchaToken?: string
    }): Promise<{ ok: boolean; session?: CloudSessionInfo; error?: string; code?: string }> =>
      ipcRenderer.invoke('cloud:sign-in', args),

    /** 找回密码：邮箱验证码换取 verification_token 后设新密码 */
    resetPassword: (args: {
      email: string
      newPassword: string
      verificationToken: string
      captchaToken?: string
    }): Promise<{ ok: boolean; error?: string; code?: string }> =>
      ipcRenderer.invoke('cloud:reset-password', args),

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

  /**
   * 版本更新：读静态站点上的 version.json（**不走云开发，不消耗资源点**）。
   * check() 没有新版本或任何失败都返回 null，渲染层不需要区分「没更新」和「查不到」。
   */
  update: {
    check: (): Promise<UpdateCheckPayload | null> => ipcRenderer.invoke('update:check'),
    /** 打开下载页：主进程只放行 https，其它地址返回 { ok: false } */
    open: (url: string): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke('update:open', url),
  },
}

contextBridge.exposeInMainWorld('guaq', api)

export type GuaqApi = typeof api
