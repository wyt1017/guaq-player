// 音频取源 + 落地编排：resolveAudio 与其 audio:resolve IPC。
//
// PLAN.md 阶段 1.2：直链只是「候选」，必须先体检再落地，落地后 <audio> 直读本地文件。
// 缓存路径 / 完整性校验 / 下载落盘 / 体积清理等实现见 ./audioCache；
// 本模块只负责「取源（handleMusicRequest）→ 落地（downloadTo）」的编排与并发去重。
import { ipcMain } from 'electron'
import { handleMusicRequest, MUSIC_TOKEN } from '../server/music'
import { audioCachePath, clearStalePart, downloadTo, markInUse, validCached } from './audioCache'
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
    // 落地成功即视为「即将在播」，上报给缓存清理跳过，避免刚下载就被按最旧删除
    if (result.ok) markInUse(file)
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
}
