// 音频取源 + 落地编排：resolveAudio 与其 audio:resolve IPC。
//
// PLAN.md 阶段 1.2：直链只是「候选」，必须先体检再落地，落地后 <audio> 直读本地文件。
// 缓存路径 / 完整性校验 / 下载落盘 / 体积清理等实现见 ./audioCache；
// 本模块只负责「取源（handleMusicRequest）→ 落地（downloadTo）」的编排与并发去重。
import { ipcMain } from 'electron'
import { handleMusicRequest, MUSIC_TOKEN } from '../server/music'
import {
  audioCachePath,
  clearStalePart,
  downloadTo,
  getCacheUsage,
  markInUse,
  releaseAudioCache,
  touchCacheFile,
  validCached,
} from './audioCache'
import type { AudioResolveResult } from './audioCache'
import { dlog } from './log'

// 同一首歌被并发请求时复用同一个 Promise，避免重复走完整条取源 + 下载链路。
// 命中缓存文件时直接复用；下载中则挂到在途 Promise 上。
const resolveInFlight = new Map<string, Promise<AudioResolveResult>>()

/** 取源并落地音频。id 为平台 id——网易云是纯数字；腾讯 mid / 酷狗 hash 是字母数字串。 */
async function resolveAudio(
  id: string | number,
  name: string,
  artist: string,
  duration: number,
  source: string = 'netease',
  quality: string = 'standard',
): Promise<AudioResolveResult> {
  // 音质档位必须进缓存路径：同一首歌不同档位是不同的音频，共用文件名
  // 会让「切到无损」永远命中旧的 128k 缓存（见 audioCachePath 注释）。
  const file = audioCachePath(id, source, quality)
  dlog(
    '[resolve] id=%s source=%s name=%j duration=%ss acceptRanges? 走缓存即回到本地文件',
    id,
    source,
    name,
    duration,
  )

  const cached = await validCached(file)
  if (cached !== null) {
    // 命中即刷新 mtime：回收按 mtime 淘汰，不刷新会让「常听的老歌」先被删（LRU 退化）。
    // 与 markInUse 一起构成「在播保护 + 使用保活」两条独立的防误删机制。
    await touchCacheFile(file)
    dlog('[resolve] id=%s 命中缓存 %s 字节，直接返回本地文件', id, cached)
    markInUse(file)
    return { ok: true, path: file, size: cached }
  }

  const inflight = resolveInFlight.get(file)
  if (inflight) return inflight

  const task = (async (): Promise<AudioResolveResult> => {
    // 崩溃/退出留下的 .part 残留不参与命中判定，这里顺手清掉
    await clearStalePart(file)

    const q = new URLSearchParams({
      server: source,
      type: 'url',
      id: String(id),
      name,
      artist,
      duration: String(duration || 0),
      quality,
      token: MUSIC_TOKEN,
    })
    // 分段计时：取源（走完整回退链）与落地（全量下载）是「取源中…」的两段耗时，
    // 用户能感知的是二者之和。此前只打了 via 不打耗时，导致「取源要等几秒」这类
    // 反馈无法定位到底慢在哪一段（回退链 vs 大文件下载），只能靠外部探针复现。
    const tFetch = Date.now()
    const resp = await handleMusicRequest(q)
    const body = (await resp.json()) as {
      url?: string
      reason?: string
      via?: string
      rejected?: number
    }
    const fetchMs = Date.now() - tFetch
    const directUrl = body.url ? String(body.url) : ''
    // rejected = 第一轮里「取到了直链但体检判定为试听片段」的候选条数。
    // 它把两种完全不同的慢/失败区分开：rejected=0 说明第一轮连直链都没拿到
    // （上游异常/超时），rejected>0 说明拿到了但都是片段、被迫走了昂贵的同名重搜。
    // 此前这个字段只存在于响应体里、日志不打，于是「取源慢」无法归因到具体阶段。
    dlog(
      '[resolve] id=%s source=%s 取源 %sms HTTP=%s reason=%s via=%s rejected=%s url=%s',
      id,
      source,
      fetchMs,
      resp.status,
      body.reason ?? 'n/a',
      body.via ?? 'n/a',
      body.rejected ?? 'n/a',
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

    const tDownload = Date.now()
    const result = await downloadTo(directUrl, file, duration)
    const downloadMs = Date.now() - tDownload
    // 落地成功即视为「即将在播」，上报给缓存清理跳过，避免刚下载就被按最旧删除
    if (result.ok) markInUse(file)
    dlog(
      '[resolve] id=%s 落地 %sms bytes=%s → 总耗时 %sms（取源 %sms + 下载 %sms）',
      id,
      downloadMs,
      result.size ?? 0,
      fetchMs + downloadMs,
      fetchMs,
      downloadMs,
    )
    return { ...result, via: body.via }
  })()

  resolveInFlight.set(file, task)
  try {
    return await task
  } finally {
    resolveInFlight.delete(file)
  }
}

export function registerAudioResolveIpc(): void {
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
        quality?: string
      },
    ) => {
      dlog('[audio:resolve] 收到请求 args=%o', args)
      // 端到端计时：从收到 IPC 到拿到本地文件路径，即渲染层「取源中…」的完整时长。
      // 失败路径也打出来 —— 「取源很久最后还是失败」比「很久但成功」更值得定位。
      const t0 = Date.now()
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
          // 白名单校验：非三档值一律当 standard，避免任意字符串流入路径/上游参数
          ['standard', 'high', 'lossless'].includes(String(args?.quality))
            ? String(args?.quality)
            : 'standard',
        )
        dlog(
          '[audio:resolve] 返回 ok=%s reason=%s via=%s path=%s 端到端 %sms',
          r.ok,
          r.reason ?? 'n/a',
          r.via ?? 'n/a',
          r.path ?? '(无)',
          Date.now() - t0,
        )
        return r
      } catch (e) {
        dlog('[audio:resolve] 异常 %s（%sms）', String(e), Date.now() - t0)
        return { ok: false, reason: 'upstream', error: String(e) }
      }
    },
  )

  // ── 缓存占用查询 / 手动释放 ──
  // 供「听歌统计」页的存储卡片使用。查询与释放都只碰 audio-cache 目录，
  // 不涉及听歌统计（那是渲染层 localStorage，见 src/lib/playStats）。
  ipcMain.handle('cache:usage', async () => {
    const u = await getCacheUsage()
    dlog('[cache] 查询占用 %s 个文件 / %s 字节', u.count, u.bytes)
    return u
  })

  ipcMain.handle('cache:release', async () => {
    const r = await releaseAudioCache()
    // 释放后回带最新占用，省去渲染层再发一次查询
    const usage = await getCacheUsage()
    return { released: r.bytes, removed: r.count, usage }
  })
}
