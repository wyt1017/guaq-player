// Electron 主进程：窗口生命周期 + 音乐 API 宿主 + 音频落地
import {
  app,
  BrowserWindow,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  net,
  protocol,
  screen,
  shell,
  Tray,
} from 'electron'
import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { mkdir, readdir, rename, stat, unlink } from 'node:fs/promises'
import { join, resolve as resolvePath, sep, extname } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web'
import { handleMusicRequest, isPreviewSize, MUSIC_TOKEN } from '../server/music'

const isDev = !app.isPackaged
const DEV_URL = process.env.VITE_DEV_SERVER_URL
const RENDERER_DIST = join(__dirname, '../dist')
const PRELOAD = join(__dirname, 'preload.cjs')
/** 渲染层通过自定义协议拉取封面，避免 file:// 下被跨源图片污染 */
const MEDIA_SCHEME = 'guaq-media'

/** 应用图标（窗口 + 系统托盘），由 build-electron.mjs 从 electron/assets 拷贝到 dist-electron/assets */
const APP_ICON = join(__dirname, 'assets/icon.png')
let tray: Tray | null = null

// 本机（部分 Windows 显卡/驱动）Chromium GPU 合成器存在缺陷：窗口被遮挡后
// 恢复时只更新左上角局部区域，其余区域停留黑帧。改用 GPU 光栅 + 软件合成，
// 实测界面完整渲染，音乐播放器 UI 负载下无可感知性能差异。
app.commandLine.appendSwitch('disable-gpu-compositing')

// Electron 默认把 userData 放在 %APPDATA%\<productName>。开发期改到项目内的
// .electron-data，避免污染系统目录，也让"清缓存"变成删一个文件夹。
if (isDev) {
  app.setPath('userData', join(__dirname, '../.electron-data'))
  app.setPath('sessionData', join(__dirname, '../.electron-data/session'))
}

let mainWindow: BrowserWindow | null = null

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 620,
    show: false,
    backgroundColor: '#05050a',
    // 自定义应用图标：任务栏/窗口切换器上显示
    icon: process.platform === 'darwin' ? undefined : APP_ICON,
    titleBarStyle: 'hidden',
    // 不启用系统 Window Controls Overlay：它自带的浅色背景控件条压在深色玻璃
    // 界面右上角非常突兀，还会盖住渲染层自绘的 .win-ctrls 按钮。窗口控制
    // 全部走渲染层自绘按钮（win:minimize / win:toggle-maximize / win:close）。
    // macOS 保留 overlay 以维持 traffic lights 的既有行为。
    titleBarOverlay: process.platform === 'darwin',
    trafficLightPosition: { x: 14, y: 18 },
    webPreferences: {
      preload: PRELOAD,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  })

  // 等待首屏真正渲染出来再显示，避免白闪
  mainWindow.once('ready-to-show', () => {
    mainWindow?.show()
    dlog('[win] ready-to-show，已显示窗口')
  })
  // 兜底：若 1.5s 内未 ready-to-show（页面渲染异常/首帧未就绪等），强制显示，
  // 避免窗口永久隐藏导致看起来「没启动」。
  setTimeout(() => {
    const w = mainWindow
    if (w && !w.isDestroyed() && !w.isVisible()) {
      w.show()
      dlog('[win] 超时兜底显示窗口')
    }
  }, 1500)

  // 调试「没声音」：把渲染层 console 转发到主进程终端，方便一起排障
  mainWindow.webContents.on(
    'console-message',
    (_event: unknown, level: number, message?: string, line?: number) => {
      const loc = line ? `[${line}] ` : ''
      console.log(`[renderer]${loc}${message ?? ''} (level=${level})`)
    },
  )

  // 站外链接一律交给系统浏览器，不在应用内开新窗
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url)
    return { action: 'deny' }
  })

  // 仅当显式声明了 Vite dev server 地址才连 dev server（开发热更时）。
  // 否则一律加载已构建的 dist 产物——loadFile 直接用绝对路径，
  // 避免拿 file: URL 再走 loadURL 那套字符串处理导致的 ERR_FILE_NOT_FOUND。
  if (isDev && DEV_URL) {
    void mainWindow.loadURL(DEV_URL)
  } else {
    void mainWindow.loadFile(join(RENDERER_DIST, 'index.html'))
  }

  // 点「关闭」时把桌面歌词浮窗一并关掉；
  // 否则只剩浮窗这一个独立置顶窗口存在，window-all-closed 不会触发，
  // 音乐随主窗渲染层销毁而停、歌词却还浮在桌面上。
  mainWindow.on('close', () => {
    if (lyricWindow && !lyricWindow.isDestroyed()) lyricWindow.close()
  })
  mainWindow.on('closed', () => {
    mainWindow = null
  })
}

// ── 系统托盘 ───────────────────────────────────────────────────────
// 常驻任务栏/菜单栏角标，提供显示窗口、最小化到托盘、退出等操作。
function createTray(): void {
  if (tray) return
  const img = nativeImage.createFromPath(APP_ICON)
  if (img.isEmpty()) {
    console.error('[tray] 图标加载失败:', APP_ICON)
    return
  }
  tray = new Tray(img)

  const toggleWindow = () => {
    if (!mainWindow) {
      createWindow()
      return
    }
    if (mainWindow.isVisible() && !mainWindow.isMinimized()) {
      mainWindow.hide()
    } else {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.show()
      mainWindow.focus()
    }
  }

  tray.setToolTip('GUAQ 音乐播放器')
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: '显示 / 隐藏窗口', click: toggleWindow },
      { type: 'separator' },
      { label: '退出', click: () => app.quit() },
    ]),
  )
  // 左键单击托盘图标：切显隐窗口
  tray.on('click', toggleWindow)
}

// ── 音乐 API 宿主 ────────────────────────────────────────────────────
// DESIGN.md 5.4：接口由主进程持有，dev 与打包走同一条代码路径。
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

// ── 自定义标题栏的窗口控制 ──────────────────────────────────────────
// titleBarStyle: 'hidden' 后系统标题栏被隐藏，需自行提供最小化/最大化/关闭。
// preload 侧用 ipcRenderer.invoke 调用，这里必须用 ipcMain.handle 注册——
// invoke 只认 handle，on 注册的监听收不到 invoke 消息（按钮会无效）。
ipcMain.handle('win:minimize', () => mainWindow?.minimize())
ipcMain.handle('win:toggle-maximize', () => {
  if (!mainWindow) return false
  if (mainWindow.isMaximized()) mainWindow.unmaximize()
  else mainWindow.maximize()
  return mainWindow.isMaximized()
})
ipcMain.handle('win:close', () => mainWindow?.close())

// ── 封面 /音频代理 ──────────────────────────────────────────────────
// 渲染层要把封面画进 canvas 取色、也要喂给 <audio>，而网易云 CDN 不带
// CORS 头。走主进程 net.fetch 转发后，同源且带 CORS 头，取色与频谱都可用。
ipcMain.handle('media:fetch', async (_e, url: string) => {
  try {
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

// 把 guaq-media 映射到「远端封面代理」与「本地缓存音频」两种用途。
// registerSchemesAsPrivileged 必须在 app ready 之前调用，否则协议无法生效。
protocol.registerSchemesAsPrivileged([
  {
    scheme: MEDIA_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
      bypassCSP: false,
    },
  },
])

// ── 音频落地 ───────────────────────────────────────────────────────
// PLAN.md 阶段 1.2：直链只是「候选」，必须先体检再落地，落地后 <audio> 直读本地文件。
// 为什么不直接把 URL 给 <audio>：
//   1. 直链含签发时间戳，约 1 小时后失效，长时间挂着的歌会突然播不出；
//   2. 走 guaq-media 代理每次播放都要拉几十兆，切换曲目明显卡顿。
// 落地为文件后 <audio> 走本地流式读取，渲染层永远不碰大对象。

type ResolveReason = 'ok' | 'preview-only' | 'network' | 'upstream' | 'missing'

interface AudioResolveResult {
  ok: boolean
  /** 本地文件绝对路径，ok 为 true 时存在 */
  path?: string
  /** 失败分类，供渲染层区分提示文案 */
  reason?: ResolveReason
  /** 取源时命中的渠道，成功时用于排查 */
  via?: string
  /** 本地文件字节数 */
  size?: number
  error?: string
}

const AUDIO_CACHE_DIR = join(app.getPath('userData'), 'audio-cache')
/** 单个音频的体积上限，超过视为异常响应而非音频，避免写盘被超大响应拖垮 */
const MAX_AUDIO_BYTES = 60 * 1024 * 1024
const DOWNLOAD_TIMEOUT_MS = 60_000

// 调试标记：日志开关，避免长期留脏输出
const DBG = true
function dlog(...args: unknown[]): void {
  if (DBG) console.log('[dbg]', ...args)
}

// 同一首歌被并发请求时复用同一个 Promise，避免重复走完整条取源 + 下载链路。
// 命中缓存文件时直接复用；下载中则挂到在途 Promise 上。
const resolveInFlight = new Map<string, Promise<AudioResolveResult>>()

function audioCachePath(id: string | number, source: string = 'netease'): string {
  // 腾讯/酷狗的平台 id 是字母数字串（mid / hash），网易云是纯数字，
  // 统一清洗为「小写字母 + 数字」，既保证跨 id 不冲突，也杜绝路径逃逸。
  const safe =
    String(id)
      .toLowerCase()
      .replace(/[^a-z0-9%]/g, '') || '0'
  const src = source.replace(/[^a-z0-9]/gi, '').toLowerCase() || 'netease'
  return join(AUDIO_CACHE_DIR, `${src}-${safe}.mp3`)
}

/** 缓存文件是否可用：存在且非空才算命中，避免上次写一半的残留被当成有效缓存 */
async function validCached(file: string): Promise<number | null> {
  try {
    const st = await stat(file)
    return st.size > 0 && st.size <= MAX_AUDIO_BYTES ? st.size : null
  } catch {
    return null
  }
}

async function removeQuietly(file: string): Promise<void> {
  try {
    await unlink(file)
  } catch {
    /* 文件可能已被清掉，忽略 */
  }
}

/**
 * 下载直链到本地缓存目录。
 * 先写 .part 临时文件，成功后 rename 到正式名——避免渲染层在下载中途
 * 把不完整文件当成有效缓存命中（autoSkip 场景下会反复播半首歌）。
 */
async function downloadTo(
  url: string,
  file: string,
  expectLen: number,
): Promise<AudioResolveResult> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), DOWNLOAD_TIMEOUT_MS)
  const part = `${file}.part`
  try {
    const resp = await net.fetch(url, { signal: ctrl.signal })
    if (!resp.ok || !resp.body) {
      return {
        ok: false,
        reason: resp.status >= 500 || resp.status === 429 ? 'network' : 'upstream',
        error: `下载失败 HTTP ${resp.status}`,
      }
    }

    const declared = Number(resp.headers.get('content-length') || 0)
    const finalUrl = resp.url || url
    const mime = resp.headers.get('content-type') || ''

    // 落地后复检：取源环节的 HEAD 体检可能被 CDN 跳过，这里拿真实字节数再判一次。
    if (expectLen > 0 && declared > 0 && isPreviewSize(declared, expectLen)) {
      await resp.body.cancel()
      return { ok: false, reason: 'preview-only', error: '音源为试听片段' }
    }
    // 上游返回了 HTML/JSON 之类的错误页而非音频
    if (/text\/html|application\/json/i.test(mime)) {
      await resp.body.cancel()
      return { ok: false, reason: 'upstream', error: `音源返回非音频内容(${mime})` }
    }
    if (declared > MAX_AUDIO_BYTES) {
      await resp.body.cancel()
      return { ok: false, reason: 'upstream', error: '音源体积异常' }
    }

    await mkdir(AUDIO_CACHE_DIR, { recursive: true })
    await pipeline(
      Readable.fromWeb(resp.body as NodeWebReadableStream<Uint8Array>),
      createWriteStream(part),
    )

    const st = await stat(part)
    if (st.size <= 0) {
      await removeQuietly(part)
      return { ok: false, reason: 'upstream', error: '音源为空' }
    }
    // 以落盘的真实字节数为准做片段判定，不依赖上游的 content-length 是否诚实
    if (expectLen > 0 && isPreviewSize(st.size, expectLen)) {
      await removeQuietly(part)
      return { ok: false, reason: 'preview-only', error: '音源为试听片段' }
    }

    await rename(part, file)
    dlog('[resolve] id落地完成 path=%s bytes=%s => ok', file, st.size)
    // 落地后异步巡检缓存体积，超限即按最旧优先清理（不阻塞播放返回）
    void enforceCacheLimit()
    return { ok: true, path: file, size: st.size, via: finalUrl }
  } catch (e) {
    await removeQuietly(part)
    const msg = String(e)
    dlog('[resolve] id落地失败 error=%s aborted=%s', msg, ctrl.signal.aborted)
    return { ok: false, reason: 'network', error: ctrl.signal.aborted ? '下载超时' : msg }
  } finally {
    clearTimeout(timer)
  }
}

/** 取源并落地音频。id 为平台 id——网易云是纯数字；腾讯 mid / 酷狗 hash 是字母数字串。 */
async function resolveAudio(
  id: string | number,
  name: string,
  artist: string,
  duration: number,
  source: string = 'netease',
): Promise<AudioResolveResult> {
  const file = audioCachePath(id, source)
  dlog(
    '[resolve] id=%s source=%s name=%j duration=%ss acceptRanges? 走缓存即回到本地文件',
    id,
    source,
    name,
    duration,
  )

  const cached = await validCached(file)
  if (cached !== null) {
    dlog('[resolve] id=%s 命中缓存 %s 字节，直接返回本地文件', id, cached)
    return { ok: true, path: file, size: cached }
  }

  const inflight = resolveInFlight.get(file)
  if (inflight) return inflight

  const task = (async (): Promise<AudioResolveResult> => {
    // 崩溃/退出留下的 .part 残留不参与命中判定，这里顺手清掉
    const stale = `${file}.part`
    if (existsSync(stale)) await removeQuietly(stale)

    const q = new URLSearchParams({
      server: source,
      type: 'url',
      id: String(id),
      name,
      artist,
      duration: String(duration || 0),
      token: MUSIC_TOKEN,
    })
    const resp = await handleMusicRequest(q)
    const body = (await resp.json()) as {
      url?: string
      reason?: string
      via?: string
      rejected?: number
    }
    const directUrl = body.url ? String(body.url) : ''
    dlog(
      '[resolve] id=%s source=%s 取源 HTTP=%s reason=%s via=%s url=%s',
      id,
      source,
      resp.status,
      body.reason ?? 'n/a',
      body.via ?? 'n/a',
      directUrl ? directUrl.slice(0, 80) : '(无)',
    )

    if (!directUrl) {
      // handleMusicRequest 已做过候选体检，全被拦下即意味着只有试听片段
      if (body.reason === 'preview-only') {
        return { ok: false, reason: 'preview-only', via: body.via }
      }
      return {
        ok: false,
        reason: resp.status >= 500 ? 'upstream' : 'missing',
        error: `取源失败 HTTP ${resp.status}`,
      }
    }

    const result = await downloadTo(directUrl, file, duration)
    if (result.ok) return { ...result, via: body.via }
    return { ...result, via: body.via }
  })()

  resolveInFlight.set(file, task)
  try {
    return await task
  } finally {
    resolveInFlight.delete(file)
  }
}

ipcMain.handle(
  'audio:resolve',
  async (
    _e,
    args: {
      id?: string | number
      name?: string
      artist?: string
      duration?: number
      source?: string
    },
  ) => {
    dlog('[audio:resolve] 收到请求 args=%o', args)
    try {
      const rawId = args?.id
      const id = String(rawId ?? '').trim()
      if (!id) return { ok: false, reason: 'missing', error: '无效的歌曲 id' }
      const r = await resolveAudio(
        id,
        String(args?.name ?? ''),
        String(args?.artist ?? ''),
        Number(args?.duration ?? 0),
        String(args?.source ?? 'netease'),
      )
      dlog(
        '[audio:resolve] 返回 ok=%s reason=%s path=%s',
        r.ok,
        r.reason ?? 'n/a',
        r.path ?? '(无)',
      )
      return r
    } catch (e) {
      dlog('[audio:resolve] 异常 %s', String(e))
      return { ok: false, reason: 'upstream', error: String(e) }
    }
  },
)

// ── 本地音频文件服务 ───────────────────────────────────────────────
// <audio> 需要一个可走 Range 的地址才能拖拽进度条，而 file:// 不可靠、
// 裸路径在渲染层也不安全（等于把任意文件读权限交给页面）。故用受控的自定义协议：
// 只允许读 audio-cache 目录内的 .mp3，其余一律 403。

function localAudioAllowed(path: string): boolean {
  const base = resolvePath(AUDIO_CACHE_DIR)
  const target = resolvePath(path)
  // 防目录穿越：必须严格落在缓存目录内，且不能只靠前缀相似（xx-evil 目录）
  if (target !== base && !target.startsWith(base + sep)) return false
  return extname(target).toLowerCase() === '.mp3'
}

/** 把 Node 的 Readable 适配成 web ReadableStream，供 protocol.handle 返回 */
function toWebStream(stream: NodeJS.ReadableStream): NodeWebReadableStream {
  return Readable.toWeb(stream as Readable) as unknown as NodeWebReadableStream
}

/**
 * 解析 Range 头并返回应回传的区间。
 * bytes=start-end / bytes=start- / bytes=-suffix 三种形态都要认，
 * 缺 Range 或格式非法则返回 null 表示按整文件 200 返回。
 */
function parseRange(header: string | null, size: number): { start: number; end: number } | null {
  if (!header) return null
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!m) return null
  const [, rawStart, rawEnd] = m
  if (rawStart === '' && rawEnd === '') return null

  let start: number
  let end: number
  if (rawStart === '') {
    const suffix = Number(rawEnd)
    if (!Number.isFinite(suffix) || suffix <= 0) return null
    start = Math.max(0, size - suffix)
    end = size - 1
  } else {
    start = Number(rawStart)
    end = rawEnd === '' ? size - 1 : Number(rawEnd)
  }
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null
  if (start >= size || start < 0 || end < start) return null
  return { start, end: Math.min(end, size - 1) }
}

function registerMediaProtocol(): void {
  protocol.handle(MEDIA_SCHEME, async (req) => {
    // 按 URL 的 host 分派：guaq-media://local 是本地缓存音频，
    // guaq-media://proxy 是远端封面。不要用 query 里的 mode 参数分派——
    // preload 只需拼地址，多一个参数就多一处可能与主进程不同步的约定。
    const { searchParams, hostname } = new URL(req.url)

    try {
      // 本地缓存音频：走流式 + Range，<audio> 才能拖拽进度
      if (hostname === 'local') {
        const path = searchParams.get('path') ?? ''
        const rangeHdr = req.headers.get('Range')
        if (!localAudioAllowed(path)) {
          dlog('[stream] local 拒绝(非法路径) path=%s', path)
          return new Response('', { status: 403 })
        }
        const st = await stat(path)
        if (!st.isFile()) {
          dlog('[stream] local 文件不存在 path=%s', path)
          return new Response('', { status: 404 })
        }

        const size = st.size
        const range = parseRange(rangeHdr, size)
        dlog(
          '[stream] local path=%s size=%s range=%s -> status=%s',
          path,
          size,
          rangeHdr ?? '(无)',
          range ? 206 : 200,
        )
        const headers: Record<string, string> = {
          'content-type': 'audio/mpeg',
          'accept-ranges': 'bytes',
          'access-control-allow-origin': '*',
          'cache-control': 'no-cache',
        }

        if (range) {
          const stream = createReadStream(path, { start: range.start, end: range.end })
          return new Response(toWebStream(stream), {
            status: 206,
            headers: {
              ...headers,
              'content-length': String(range.end - range.start + 1),
              'content-range': `bytes ${range.start}-${range.end}/${size}`,
            },
          })
        }

        const stream = createReadStream(path)
        return new Response(toWebStream(stream), {
          status: 200,
          headers: { ...headers, 'content-length': String(size) },
        })
      }

      // 远端封面代理：取色需要 CORS 头
      const target = searchParams.get('url') ?? ''
      const resp = await net.fetch(target)
      const body = await resp.arrayBuffer()
      return new Response(body, {
        status: resp.status,
        headers: {
          'content-type': resp.headers.get('content-type') ?? 'application/octet-stream',
          // 自定义协议默认是不透明源，取色时 img.crossOrigin='anonymous' 的
          // CORS 校验会失败，必须显式放行，否则 getImageData 抛 SecurityError
          'access-control-allow-origin': '*',
          'cache-control': 'public, max-age=86400',
        },
      })
    } catch {
      return new Response('', { status: 502 })
    }
  })
}

/** 启动时清掉历史残留的 .part 文件（上次异常退出可能留下半截文件） */
async function cleanupPartFiles(): Promise<void> {
  try {
    await mkdir(AUDIO_CACHE_DIR, { recursive: true })
    const files = await readdir(AUDIO_CACHE_DIR)
    await Promise.all(
      files.filter((f) => f.endsWith('.part')).map((f) => removeQuietly(join(AUDIO_CACHE_DIR, f))),
    )
  } catch {
    /* 目录不可用时忽略，用户Data目录异常不应阻塞启动 */
  }
}

// 缓存体积上限：每首约 3~10MB，1GB 约可存一两百首。超过后按最旧优先清理，
// 否则 audio-cache 只增不减，长期使用会吃满磁盘。
const AUDIO_CACHE_LIMIT_BYTES = 1024 * 1024 * 1024

async function enforceCacheLimit(): Promise<void> {
  try {
    const entries = await readdir(AUDIO_CACHE_DIR)
    const files: Array<{ file: string; size: number; mtime: number }> = []
    let total = 0
    for (const f of entries) {
      if (!f.endsWith('.mp3')) continue
      try {
        const st = await stat(join(AUDIO_CACHE_DIR, f))
        if (st.isFile()) {
          files.push({ file: join(AUDIO_CACHE_DIR, f), size: st.size, mtime: st.mtimeMs })
          total += st.size
        }
      } catch {
        /* 单个文件 stat 失败不阻塞整体清理 */
      }
    }
    if (total <= AUDIO_CACHE_LIMIT_BYTES) return
    files.sort((a, b) => a.mtime - b.mtime)
    for (const f of files) {
      if (total <= AUDIO_CACHE_LIMIT_BYTES) break
      await removeQuietly(f.file)
      total -= f.size
    }
    dlog('[cache] 超限清理完成，audio-cache 剩余 %s 字节', total)
  } catch {
    /* 清理失败不影响播放 */
  }
}

app.whenReady().then(() => {
  void cleanupPartFiles()
  void enforceCacheLimit()
  registerMediaProtocol()
  createWindow()
  createTray()

  // macOS：点击 Dock 图标时若无窗口则新建；并设置 Dock 图标
  if (process.platform === 'darwin' && !app.dock.isVisible()) {
    try {
      app.dock.setIcon(nativeImage.createFromPath(APP_ICON))
    } catch {
      /* Dock 图标设置失败不影响运行 */
    }
  }
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

// ── 单实例：再次启动时聚焦已有窗口 ──
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  })
}

// 桌面歌词浮窗：独立透明置顶小窗。默认鼠标穿透（锁定），可在设置里解锁拖动移动。
// 样式（字号/颜色/单双行/锁定）由主窗渲染层经 lyric:prefs IPC 推送，浮窗用 CSS 变量热更。
let lyricWindow: BrowserWindow | null = null

// 歌词浮窗当前样式偏好（可持久化、可拖动、可改色改字号）。
interface LyricPrefs {
  /** single=只显示当前句；double=上一/当前/下一 */
  mode: 'single' | 'double'
  /** 当前句字号 px */
  fontSize: number
  /** 当前句颜色 */
  cur: string
  /** 上下句（次要行）颜色 */
  dim: string
  /** true=锁定鼠标穿透（不挡操作）；false=解锁可拖动移动 */
  locked: boolean
}
const LYRIC_DEFAULT_PREFS: LyricPrefs = {
  mode: 'double',
  fontSize: 22,
  cur: '#ffffff',
  dim: '#aab2bd',
  locked: true,
}
let lyricPrefs: LyricPrefs = { ...LYRIC_DEFAULT_PREFS }

/**
 * 歌词浮窗 HTML。由于浮窗内容是内联 data URL，初始偏好通过注入到页面脚本里
 * 的 LYRIC_INIT 常量传递；运行时再由主进程 did-finish-load / lyric:prefs 推送最新值。
 */
function lyricHtml(initial: LyricPrefs): string {
  const initScript = `window.LYRIC_INIT=${JSON.stringify({
    mode: initial.mode,
    fontSize: initial.fontSize,
    cur: initial.cur,
    dim: initial.dim,
    locked: initial.locked,
  })};`
  return `<!doctype html>
<meta charset="utf-8">
<style>
*{ box-sizing:border-box; user-select:none }
html,body{ margin:0; height:100%; background:transparent; overflow:hidden;
  font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif; }
/* 解锁拖动态：整窗可拖（app-region 会接管鼠标，正好让解锁时把窗口拖到任意位置） */
body.draggable{ -webkit-app-region: drag; }
.wrap{ height:100%; display:flex; flex-direction:column; justify-content:center;
  align-items:center; gap:5px; padding:6px 16px; text-align:center;
  background:rgba(6,6,12,.32); backdrop-filter:blur(6px);
  border:1px solid rgba(255,255,255,.08); border-radius:14px; }
.row{ transition:all .28s ease; white-space:nowrap; max-width:100%; overflow:hidden;
  text-overflow:ellipsis; line-height:1.4; }
.row.dim{ color:var(--lk-dim,#ffffff73); font-size:calc(var(--lk-fs,22px) * .72); }
.row.cur{ color:var(--lk-cur,#ffffff); font-size:var(--lk-fs,22px); font-weight:700;
  text-shadow:0 0 10px var(--lk-glow,#8ab4ffd9); }
.row.hint{ color:var(--lk-dim,#ffffff73); font-size:calc(var(--lk-fs,22px) * .64); }
/* 行数控制：单行=只显示当前句；双行=当前句+下一句（上一句隐藏） */
body.single #prev, body.single #next { display: none; }
body.double #prev { display: none; }
</style>
<div class="wrap">
  <div id="prev" class="row dim"></div>
  <div id="cur"  class="row cur"></div>
  <div id="next" class="row dim"></div>
</div>
<script>
  ${initScript}
  var root = document.documentElement;
  // 应用样式偏好：字号/颜色/单行/锁定拖动
  function applyPref(prefs){
    if(!prefs) return;
    var fs = prefs.fontSize || 22;
    root.style.setProperty('--lk-fs', fs + 'px');
    root.style.setProperty('--lk-cur', prefs.cur || '#ffffff');
    root.style.setProperty('--lk-dim', prefs.dim || 'rgba(255,255,255,.72)');
    root.style.setProperty('--lk-glow', (prefs.cur || '#ffffff') + '80');
    document.body.classList.toggle('single', prefs.mode === 'single');
    document.body.classList.toggle('double', prefs.mode !== 'single');
    document.body.classList.toggle('draggable', !!prefs.locked === false);
  }
  function $(id){ return document.getElementById(id); }
  function render(d){
    d = d || {};
    fill('prev', d.prev || '');
    fill('cur', d.line || '', 'cur', d.playing ? '…' : '桌面歌词');
    fill('next', d.next || '');
  }
  function fill(id, txt, cls, fallback){
    var el = $(id); if(!el) return;
    var s = (txt && String(txt).trim()) ? txt : (id==='cur' ? (fallback || '') : '');
    el.textContent = s;
    el.className = 'row ' + (id==='cur' ? (s==='' ? 'hint' : cls) : 'dim');
  }
  applyPref(window.LYRIC_INIT || {});
  if (window.guaq && window.guaq.onLyric) window.guaq.onLyric(render);
  if (window.guaq && window.guaq.onLyricPrefs) window.guaq.onLyricPrefs(applyPref);
</script>`
}

// 把当前偏好推给浮窗（颜色/字号/单行/锁定）
function sendLyricPrefs(): void {
  if (!lyricWindow || !lyricWindow.webContents || lyricWindow.webContents.isDestroyed()) return
  lyricWindow.webContents.send('lyric:prefs', { ...lyricPrefs })
}

// 歌词由主窗按行下发（上一/当前/下一），浮窗直接展示这三行。
function createLyricWindow(): void {
  if (lyricWindow) return
  lyricWindow = new BrowserWindow({
    width: 560,
    height: 120,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    focusable: false,
    hasShadow: false,
    webPreferences: {
      // 复用同 preload，浮窗页才能通过 window.guaq.onLyric 接收歌词
      preload: PRELOAD,
      contextIsolation: true,
      nodeIntegration: false,
    },
  })
  lyricWindow.setAlwaysOnTop(true, 'screen-saver')
  // 默认锁定穿透（可选拖动态由预置/设置决定）
  lyricWindow.setIgnoreMouseEvents(lyricPrefs.locked, { forward: true })
  // 横条落在主屏底部居中，避免与主界面重叠
  const { width: screenW, height: screenH } = screen.getPrimaryDisplay().workAreaSize
  const [w, h] = lyricWindow.getSize()
  lyricWindow.setPosition(Math.round((screenW - w) / 2), screenH - h - 40)

  const url = 'data:text/html;charset=utf-8,' + encodeURIComponent(lyricHtml(lyricPrefs))
  void lyricWindow.loadURL(url)

  lyricWindow.webContents.on('did-finish-load', () => sendLyricPrefs())

  lyricWindow.on('closed', () => {
    lyricWindow = null
  })
}

/** 桌面歌词载荷：上一句/当前句/下一句，由主窗渲染进程算好下推 */
interface LyricPayload {
  prev?: string
  line?: string
  next?: string
  playing: boolean
}

// 显示/隐藏浮窗；不存在则先创建
function toggleLyric(): void {
  if (!lyricWindow) {
    createLyricWindow()
    return
  }
  if (lyricWindow.isVisible()) lyricWindow.hide()
  else lyricWindow.showInactive()
}

// 桌面歌词开关（供渲染层按钮 / 主窗体内部快捷键调用）
ipcMain.on('lyric:toggle', () => toggleLyric())

// 主窗按行（上一/当前/下一）下发当前歌词快照给浮窗
ipcMain.on('lyric:set', (_e, payload: Partial<LyricPayload>) => {
  if (!lyricWindow || !lyricWindow.webContents || lyricWindow.isDestroyed()) return
  if (!lyricWindow.isVisible()) return
  lyricWindow.webContents.send('lyric:data', {
    prev: payload.prev,
    line: payload.line,
    next: payload.next,
    playing: !!payload.playing,
  })
})

// 主窗渲染层（右键按钮弹出的设置）推来歌词偏好：改颜色/字号/单双行/锁定。
// 锁定状态直接影响鼠标穿透（解锁后可拖动移动），并同步推给浮窗热更样式。
ipcMain.on('lyric:prefs', (_e, prefs: Partial<LyricPrefs>) => {
  lyricPrefs = { ...lyricPrefs, ...(prefs ?? {}) }
  if (lyricWindow && !lyricWindow.isDestroyed()) {
    lyricWindow.setIgnoreMouseEvents(lyricPrefs.locked, { forward: true })
  }
  sendLyricPrefs()
})

// 全局热键：Ctrl/Cmd+Shift+L 快速开关桌面歌词（不依赖主窗焦点）
app.whenReady().then(() => {
  globalShortcut.register('CommandOrControl+Shift+L', () => toggleLyric())
})
process.on('will-quit', () => globalShortcut.unregisterAll())
