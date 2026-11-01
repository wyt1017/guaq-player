// 预取（借鉴 Mineradio 的 gapless 预取思路，Phase 1 秒切）：
// 提前把「接下来会播的歌」取源落地，让「自然播完 → 下一首」省掉取源/下载的等待。
//
// 三条安全约束（对应 AGENTS.md 取源约定与 engine 的竞态守卫）：
// 1. 静默 best-effort：失败不提示、不写 triedNoSource、不动统计——这些逻辑全挂在
//    loadAndPlay 里，预取只调 fetchSongUrl（桌面端在主进程完成取源→体检→落盘），
//    失败的歌留给真实切歌时走正常报错流程。
// 2. 预取与真实续播共用同一判定：调用方必须用 engine.peekNextSongs()（纯函数）
//    决定预取谁；预测不了的场景它返回空，宁可少预取也不预取错歌。
// 3. 串行落地：预取不该和当前曲的加载抢带宽，一次只下载一首。
import { keyOf } from './types'
import type { Song } from './types'
import { fetchSongUrl } from '../../lib/musicApi'

/** 已确认「取源成功且已落地/已拿到可播地址」的歌曲主键。自然播完时命中即跳过 2.6s 缓冲立即切歌。 */
const readyKeys = new Set<string>()

/** 在途预取：同一首歌只发一次，重复调用挂到同一个 Promise 上（与主进程 resolveInFlight 双保险）。 */
const inflight = new Map<string, Promise<boolean>>()

/** 串行下载链：逐首落地，避免并发下载挤占当前曲加载的带宽。 */
let chain: Promise<void> = Promise.resolve()

function prefetchOne(song: Song): Promise<boolean> {
  const key = keyOf(song)
  const hit = inflight.get(key)
  if (hit) return hit
  const task = (async () => {
    try {
      const r = await fetchSongUrl(song)
      // 桌面端 r.url 是本地缓存文件的 guaq-media 协议地址（下载落盘已在主进程完成）；
      // Web 端是同源代理地址（只预热了取源 JSON，无下载，同样无害）。
      if (r.url) {
        readyKeys.add(key)
        return true
      }
      return false
    } catch {
      return false
    } finally {
      inflight.delete(key)
    }
  })()
  inflight.set(key, task)
  return task
}

/**
 * 预取接下来要播的歌。必须在「当前曲已成功出声」后调用——此时当前曲的
 * 取源/下载已结束（或命中缓存），预取不会和它抢带宽。
 */
export function schedulePrefetch(songs: Song[]): void {
  const list = songs.filter((s) => {
    const k = keyOf(s)
    return !readyKeys.has(k) && !inflight.has(k)
  })
  for (const song of list) {
    // 排进串行链。prefetchOne 内部吞掉一切异常，链不会断。
    chain = chain.then(() => prefetchOne(song)).then(() => {})
  }
}

/** 该歌是否已预取就绪（供 engine 在自然播完时决定是否跳过 2.6s 缓冲） */
export function isPrefetchReady(song: Song): boolean {
  return readyKeys.has(keyOf(song))
}
