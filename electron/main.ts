// Electron 主进程：窗口生命周期 + 音乐 API 宿主 + 音频落地
import { app, BrowserWindow, ipcMain, net, protocol, shell } from 'electron'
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
  mainWindow.webContents.on('console-message', (_event: unknown, level: number, message?: string, line?: number) => {
    const loc = line ? `[${line}] ` : ''
    console.log(`[renderer]${loc}${message ?? ''} (level=${level})`)
  })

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

  mainWindow.on('closed', () => {
    mainWindow = null
  })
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
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, bypassCSP: false },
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
  const safe = String(id).toLowerCase().replace(/[^a-z0-9%]/g, '') || '0'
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
async function downloadTo(url: string, file: string, expectLen: number): Promise<AudioResolveResult> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), DOWNLOAD_TIMEOUT_MS)
  const part = `${file}.part`
  try {
    const resp = await net.fetch(url, { signal: ctrl.signal })
    if (!resp.ok || !resp.body) {
      return { ok: false, reason: resp.status >= 500 || resp.status === 429 ? 'network' : 'upstream', error: `下载失败 HTTP ${resp.status}` }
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
    await pipeline(Readable.fromWeb(resp.body as NodeWebReadableStream<Uint8Array>), createWriteStream(part))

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
async function resolveAudio(id: string | number, name: string, artist: string, duration: number, source: string = 'netease'): Promise<AudioResolveResult> {
  const file = audioCachePath(id, source)
  dlog('[resolve] id=%s source=%s name=%j duration=%ss acceptRanges? 走缓存即回到本地文件', id, source, name, duration)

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
    const body = (await resp.json()) as { url?: string; reason?: string; via?: string; rejected?: number }
    const directUrl = body.url ? String(body.url) : ''
    dlog('[resolve] id=%s source=%s 取源 HTTP=%s reason=%s via=%s url=%s', id, source, resp.status, body.reason ?? 'n/a', body.via ?? 'n/a', directUrl ? directUrl.slice(0, 80) : '(无)')

    if (!directUrl) {
      // handleMusicRequest 已做过候选体检，全被拦下即意味着只有试听片段
      if (body.reason === 'preview-only') {
        return { ok: false, reason: 'preview-only', via: body.via }
      }
      return { ok: false, reason: resp.status >= 500 ? 'upstream' : 'missing', error: `取源失败 HTTP ${resp.status}` }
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

ipcMain.handle('audio:resolve', async (_e, args: { id?: string | number; name?: string; artist?: string; duration?: number; source?: string }) => {
  dlog('[audio:resolve] 收到请求 args=%o', args)
  try {
    const rawId = args?.id
    const id = String(rawId ?? '').trim()
    if (!id) return { ok: false, reason: 'missing', error: '无效的歌曲 id' }
    const r = await resolveAudio(id, String(args?.name ?? ''), String(args?.artist ?? ''), Number(args?.duration ?? 0), String(args?.source ?? 'netease'))
    dlog('[audio:resolve] 返回 ok=%s reason=%s path=%s', r.ok, r.reason ?? 'n/a', r.path ?? '(无)')
    return r
  } catch (e) {
    dlog('[audio:resolve] 异常 %s', String(e))
    return { ok: false, reason: 'upstream', error: String(e) }
  }
})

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
        dlog('[stream] local path=%s size=%s range=%s -> status=%s', path, size, rangeHdr ?? '(无)', range ? 206 : 200)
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
    await Promise.all(files.filter((f) => f.endsWith('.part')).map((f) => removeQuietly(join(AUDIO_CACHE_DIR, f))))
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

  // macOS：点击 Dock 图标时若无窗口则新建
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

