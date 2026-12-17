// 音频落地缓存层：缓存路径、完整性校验、下载落盘、体积上限清理。
//
// PLAN.md 阶段 1.2：直链只是「候选」，必须先体检再落地，落地后 <audio> 直读本地文件。
// 为什么不直接把 URL 给 <audio>：
//   1. 直链含签发时间戳，约 1 小时后失效，长时间挂着的歌会突然播不出；
//   2. 走 guaq-media 代理每次播放都要拉几十兆，切换曲目明显卡顿。
// 落地为文件后 <audio> 走本地流式读取，渲染层永远不碰大对象。
import { app, net } from 'electron'
import { createWriteStream, existsSync } from 'node:fs'
import { mkdir, readdir, rename, stat, unlink, utimes } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web'
import { assertPublicTarget, isPreviewSize } from '../server/music'
import { dlog } from './log'

export type ResolveReason = 'ok' | 'preview-only' | 'network' | 'upstream' | 'missing' | 'disk'

export interface AudioResolveResult {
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
  /**
   * 本次给的是「先出声」的降级音质（高品质档下先用标准档起播，目标音质转后台缓存）。
   * 界面据此提示「本次为标准音质，高品质就绪后自动切换」，不能静默降级。
   */
  degraded?: boolean
}

/**
 * 音频缓存目录。
 *
 * 必须是**惰性求值**（函数），不能在模块顶层算成常量：
 *   main.ts 里 `app.setPath('userData', …)`（dev 期改到项目内 .electron-data）
 *   写在 import 语句**之后**，而 ES 模块的 import 会被提升到文件顶部先执行。
 *   若写成 `export const AUDIO_CACHE_DIR = join(app.getPath('userData'), …)`，
 *   该值在 import 阶段就已固化为 Electron 默认的 %APPDATA%\<productName>，
 *   之后 setPath 再也改不动它 —— dev 版会把缓存写进打包版目录，
 *   导致「开发期污染正式版缓存」且「dev 配置的 userData 形同虚设」。
 */
export function getAudioCacheDir(): string {
  return join(app.getPath('userData'), 'audio-cache')
}
/** 单个音频的体积上限，超过视为异常响应而非音频，避免写盘被超大响应拖垮 */
const MAX_AUDIO_BYTES = 150 * 1024 * 1024
const DOWNLOAD_TIMEOUT_MS = 120_000

// 缓存体积上限：标准档每首 3~10MB、320k 档约 12MB、无损档 50~80MB。
// 1GB 在无损档只存得下十几首（每次播放都重新下载，体验倒退），提到 4GB——
// 无损约 60 首、320k 约 340 首，超出仍按最旧优先清理，磁盘占用有界。
const AUDIO_CACHE_LIMIT_BYTES = 4 * 1024 * 1024 * 1024

/**
 * 缓存文件路径。`quality` 必须编进文件名：同一个 id 在不同音质档下是**不同的音频**
 * （128k 与无损差十几倍体积），共用一个文件会让「切到无损」永远命中旧的 128k 缓存。
 * 标准档不加后缀以兼容历史缓存；无损档换 .flac 扩展名只是可读性，解码按内容嗅探。
 */
export function audioCachePath(
  id: string | number,
  source: string = 'netease',
  quality: string = 'standard',
): string {
  // 腾讯/酷狗的平台 id 是字母数字串（mid / hash），网易云是纯数字，
  // 统一清洗为「小写字母 + 数字」，既保证跨 id 不冲突，也杜绝路径逃逸。
  const safe =
    String(id)
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '') || '0'
  const src = source.replace(/[^a-z0-9]/gi, '').toLowerCase() || 'netease'
  // 后缀只认白名单两档，其余值（含非法输入）一律当标准档，杜绝路径段注入
  const tag = quality === 'high' ? '-hi320' : quality === 'lossless' ? '-flac' : ''
  const ext = quality === 'lossless' ? '.flac' : '.mp3'
  return join(getAudioCacheDir(), `${src}-${safe}${tag}${ext}`)
}

/**
 * 计入「缓存上限 / 占用统计 / 可释放」的音频文件后缀。
 *
 * 为什么抽成一个函数：enforceCacheLimit / getCacheUsage / releaseAudioCache 三处各自
 * 写死后缀时会悄悄漂移 —— v1.14.0 三处都只认 `.mp3`，而无损档落盘的是 `.flac`
 * （见 audioCachePath），于是无损文件**不计入上限、不会被清理、「释放缓存」也删不掉**：
 * 磁盘无界增长，且全程不报任何错。三处共用同一份口径，并与 audioCachePath 的落盘后缀一致。
 * `.part`（下载中的临时文件）刻意不算：它不是可播放的缓存。
 */
export function isCacheAudioFile(name: string): boolean {
  const lower = name.toLowerCase()
  return lower.endsWith('.mp3') || lower.endsWith('.flac')
}

/** 缓存文件是否可用：存在且非空才算命中，避免上次写一半的残留被当成有效缓存 */
export async function validCached(file: string): Promise<number | null> {
  try {
    const st = await stat(file)
    return st.size > 0 && st.size <= MAX_AUDIO_BYTES ? st.size : null
  } catch {
    return null
  }
}

/**
 * 命中缓存时把 mtime 顶到「现在」——回收策略的 LRU 保活。
 *
 * 为什么必须有：`enforceCacheLimit` 按 `mtime` 从旧到新淘汰（见下方 sort），
 * 而文件 mtime 是**首次下载**的时刻，播放本身不会改它。于是「每天听的老歌」
 * 的 mtime 永远停在很久以前，一超限就被优先删掉，下次再听还得重新下载几十兆；
 * 反过来「只点过一次的新歌」mtime 很新，始终存活。这是 LRU 退化成了「FIFO 反序」。
 *
 * 只在命中时打一次 utimes（一首歌一次 syscall），不做定时批量刷新——
 * 刷新频率不需要高于「每次实际使用」。
 *
 * 失败静默：文件可能刚被并发清理掉，此时刷新失败不影响本次播放（<audio> 已经
 * 打开句柄），下一次取源会重新下载。
 */
export async function touchCacheFile(file: string): Promise<void> {
  try {
    const now = new Date()
    await utimes(file, now, now)
  } catch {
    /* 文件已被回收 / 权限异常：不影响播放 */
  }
}

// 当前正在播放的缓存文件：由 audioResolve 在把本地路径交给渲染层时上报。
// 清理按「最旧优先」删除，若把正在播的那首删掉，<audio> 会立刻读流失败中断播放，
// 故清理时跳过它（其余文件照常回收，上限仍能收敛）。
let inUseFile: string | null = null

/** 上报当前在播的缓存文件（audioResolve 每次把本地路径交给渲染层时调用） */
export function markInUse(file: string): void {
  inUseFile = file
}

export async function removeQuietly(file: string): Promise<void> {
  try {
    await unlink(file)
  } catch {
    /* 文件可能已被清掉，忽略 */
  }
}

/**
 * 上游 CDN 要求特定 Referer 才能下载的域名表。
 *
 * 目前只有 B 站：`dash.audio[].baseUrl` 指向 bilivideo 系列 CDN，实测**不带 Referer
 * 一律 403**（HEAD 同样 403），带上 `Referer: https://www.bilibili.com/` 才 200。
 * 这条规则收敛在下载器里，而不是让源返回一个「下载要用的请求头」：
 * 否则取源契约（MetaHit）要新增字段，一路穿透 music.ts → cacheSet → IPC → audioResolve，
 * 四处都得同步，且每加一个源就多一处会漂移的约定。放在这里只有一处。
 */
const REFERER_RULES: Array<{ host: RegExp; referer: string }> = [
  {
    host: /(^|\.)(bilivideo\.com|bilivideo\.cn|bilibili\.com)$/i,
    referer: 'https://www.bilibili.com/',
  },
]

/** 按目标 URL 的 host 决定下载时要补的请求头（目前只补 Referer） */
function downloadHeaders(rawUrl: string): Record<string, string> {
  try {
    const host = new URL(rawUrl).hostname
    for (const r of REFERER_RULES) if (r.host.test(host)) return { Referer: r.referer }
  } catch {
    /* URL 非法：不补头，交给下载失败路径如实回报 */
  }
  return {}
}

/**
 * 下载直链到本地缓存目录。
 * 先写 .part 临时文件，成功后 rename 到正式名——避免渲染层在下载中途
 * 把不完整文件当成有效缓存命中（autoSkip 场景下会反复播半首歌）。
 */
export async function downloadTo(
  url: string,
  file: string,
  expectLen: number,
): Promise<AudioResolveResult> {
  // SSRF 复检（与取源环节同一份 assertPublicTarget，校验清单只维护一处）：
  // 直链来自上游，主进程不能对任意地址发 net.fetch —— 内网服务与云元数据端点
  // （169.254.169.254）必须在这里挡住。失败归 missing 且不重试：这不是网络问题，
  // 而是「这个地址本就不该被访问」。
  if (!(await assertPublicTarget(url))) {
    return { ok: false, reason: 'missing', error: '音源地址不受支持' }
  }
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), DOWNLOAD_TIMEOUT_MS)
  const part = `${file}.part`
  try {
    const resp = await net.fetch(url, { signal: ctrl.signal, headers: downloadHeaders(url) })
    if (!resp.ok || !resp.body) {
      // 非 2xx 时上游常带一段错误页 body；不 cancel 会把连接挂在 socket 上，
      // 长时间批量取源会累积泄漏。cancel 失败不影响下面的错误分类。
      await resp.body?.cancel().catch(() => {})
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
    // br 传 0：下载前无从得知该直链的真实码率，走 isPreviewSize 的「未知码率」分支
    // （按 128kbps 标称值 + 宽松阈值），不会把低码率完整音频误判为片段。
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

    await mkdir(getAudioCacheDir(), { recursive: true })
    await pipeline(
      Readable.fromWeb(resp.body as NodeWebReadableStream<Uint8Array>),
      createWriteStream(part),
    )

    const st = await stat(part)
    if (st.size <= 0) {
      await removeQuietly(part)
      return { ok: false, reason: 'upstream', error: '音源为空' }
    }
    // 以落盘的真实字节数为准做片段判定，不依赖上游的 content-length 是否诚实。
    // 判定已足够保守（见 isPreviewSize），命中即认为确为片段，回报 preview-only。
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
    // 区分「网络/上游失败」与「本地写盘失败」。
    // 写盘失败（EPERM/EACCES/ENOSPC/EROFS）此前一律归 network，界面显示
    // 「网络异常，检查连接」——而网络其实完全正常，用户照提示排查永远修不好。
    // 这类失败归 upstream 之外的语义仍不精确，故单独给 'disk' 分类。
    const isDiskErr = /EPERM|EACCES|ENOSPC|EROFS|EBUSY|ENOTDIR|EISDIR|ENOENT/i.test(msg)
    if (isDiskErr) {
      return { ok: false, reason: 'disk', error: `缓存写入失败：${msg}` }
    }
    return { ok: false, reason: 'network', error: ctrl.signal.aborted ? '下载超时' : msg }
  } finally {
    clearTimeout(timer)
  }
}

/** 启动时清掉历史残留的 .part 文件（上次异常退出可能留下半截文件） */
export async function cleanupPartFiles(): Promise<void> {
  try {
    const dir = getAudioCacheDir()
    await mkdir(dir, { recursive: true })
    const files = await readdir(dir)
    await Promise.all(
      files.filter((f) => f.endsWith('.part')).map((f) => removeQuietly(join(dir, f))),
    )
  } catch {
    /* 目录不可用时忽略，用户Data目录异常不应阻塞启动 */
  }
}

export async function enforceCacheLimit(): Promise<void> {
  try {
    const dir = getAudioCacheDir()
    const entries = await readdir(dir)
    const files: Array<{ file: string; size: number; mtime: number }> = []
    let total = 0
    for (const f of entries) {
      if (!isCacheAudioFile(f)) continue
      try {
        const st = await stat(join(dir, f))
        if (st.isFile()) {
          files.push({ file: join(dir, f), size: st.size, mtime: st.mtimeMs })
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
      // 跳过正在播放的文件：删掉它会让 <audio> 读流失败、当前曲中断
      if (f.file === inUseFile) continue
      await removeQuietly(f.file)
      total -= f.size
    }
    dlog('[cache] 超限清理完成，audio-cache 剩余 %s 字节', total)
  } catch {
    /* 清理失败不影响播放 */
  }
}

/** 崩溃/退出留下的 .part 残留不参与命中判定，取源前顺手清掉 */
export async function clearStalePart(file: string): Promise<void> {
  const stale = `${file}.part`
  if (existsSync(stale)) await removeQuietly(stale)
}

/**
 * 统计缓存占用（字节）与文件数，供「释放缓存」界面展示。
 * 只算 .mp3 / .flac（isCacheAudioFile），与 enforceCacheLimit 的统计口径保持一致
 * （.part 是临时文件，不算数）。
 */
export async function getCacheUsage(): Promise<{ bytes: number; count: number }> {
  try {
    const dir = getAudioCacheDir()
    const entries = await readdir(dir)
    let bytes = 0
    let count = 0
    for (const f of entries) {
      if (!isCacheAudioFile(f)) continue
      try {
        const st = await stat(join(dir, f))
        if (st.isFile()) {
          bytes += st.size
          count++
        }
      } catch {
        /* 单个文件 stat 失败不影响整体统计 */
      }
    }
    return { bytes, count }
  } catch {
    // 目录尚不存在（从未缓存过）也走这里：视作 0，而非报错
    return { bytes: 0, count: 0 }
  }
}

/**
 * 释放缓存：清空 audio-cache 下的音频文件与残留 .part。
 *
 * 保留正在播放的文件：删掉它会让 <audio> 读流失败、当前曲当场中断——
 * 这与 enforceCacheLimit 跳过 inUseFile 是同一个理由。
 * 只清音频缓存，不动听歌统计（那是另一个 key，见 src/lib/playStats）。
 *
 * 返回释放的字节数与文件数，供界面显示「已释放 X MB」。
 */
export async function releaseAudioCache(): Promise<{ bytes: number; count: number }> {
  const dir = getAudioCacheDir()
  let bytes = 0
  let count = 0
  try {
    const entries = await readdir(dir)
    for (const f of entries) {
      // 音频缓存（.mp3 / .flac）与 .part 一并回收；其余非缓存文件不碰，
      // 避免误删用户/系统放进来的东西
      if (!isCacheAudioFile(f) && !f.endsWith('.part')) continue
      const file = join(dir, f)
      // 在播曲与其 .part 跳过：中断当前播放的代价远大于回收这点空间
      if (file === inUseFile || `${file}` === `${inUseFile}.part`) continue
      try {
        const st = await stat(file)
        if (!st.isFile()) continue
        await removeQuietly(file)
        bytes += st.size
        count++
      } catch {
        /* 单个文件处理失败不阻塞整体释放 */
      }
    }
    dlog('[cache] 手动释放完成，回收 %s 个文件 / %s 字节（已跳过在播曲）', count, bytes)
  } catch {
    /* 目录不可用时视作无事可做 */
  }
  return { bytes, count }
}
