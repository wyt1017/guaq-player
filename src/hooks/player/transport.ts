// 网络传输层（重构 P1 步骤 3 必需：先于 lyric 抽出，避免 lyric/usePlayer 循环 import）。
//
// 从 usePlayer.ts 原样搬出超时常量与音乐 API 统一入口。之所以并到「步骤 3」而不是
// 原计划的「步骤 4（musicApi）」：fetchLyrics 依赖 musicJson，若先抽 lyric 就会让
// lyric.ts 反向 import usePlayer.ts 形成环。故把最底层的 transport 提前落位，
// 后续 musicApi.ts（searchSongs/toplist/fetchSongUrl）直接复用它。
//
// 双通道返回结构一致：
// - 桌面端：走 preload 暴露的 IPC，由主进程直接 import handleMusicRequest。
//   dev（连 vite）与打包（loadFile 静态）走同一条代码路径，不会出现「开发能播、
//   打包 404」——因为它压根不依赖 vite 中间件。
// - Web 预览：无主进程时退回同源 /api/music（仅 vite dev 中间件提供）。
// 两条通道最终都由 server/music.ts 的 handleMusicRequest 出结果，参数完全相同。

// 音乐 API 访问令牌（与服务端 server/music.ts 的 MUSIC_TOKEN 保持一致，url/lrc 接口校验用）。
//
// 为什么这里必须重复一份字面量、而不能 import 服务端常量：
//   tsconfig.json 的 include 只有 src，且 server/music.ts 依赖 @meting/core /
//   aes-js / node:crypto —— 渲染层 import 它会把服务端依赖拖进浏览器包并直接报错。
// 因此两处必须手工同步。改令牌时务必同时改 server/music.ts:33。
//
// 安全定位：该令牌会出现在前端产物里，**不是安全边界**，只能挡住「扫到接口就当
// 公开代理用」的无意滥用。生产环境渲染层走 IPC（musicHost.ts），不暴露 HTTP 端点；
// /api/audio 与 /api/music 仅存在于 vite dev 中间件。
export const MUSIC_TOKEN = 'guaq-player-2026'

// 网络请求统一超时：上游/主进程任一环节挂起时不能无限等，否则「取源中…」永久转圈。
// 超时按各调用方既有错误路径收敛（搜索→失败提示、取源→network、歌词→空、榜单→error）
const REQUEST_TIMEOUT_MS = 20_000

export function withTimeout<T>(p: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('request timeout')), REQUEST_TIMEOUT_MS)
    p.then(
      (v) => {
        clearTimeout(t)
        resolve(v)
      },
      (e) => {
        clearTimeout(t)
        reject(e)
      },
    )
  })
}

/** 音乐 API 统一入口；双通道（桌面 IPC / Web 同源代理）返回结构一致 */
export async function musicJson<T>(params: Record<string, string>): Promise<T> {
  const guaq = typeof window !== 'undefined' ? window.guaq : undefined
  if (guaq?.isDesktop) {
    const payload = await withTimeout(guaq.music(params))
    // 主进程按 Uint8Array 传响应体（结构化克隆按字节复制，不膨胀）。
    // 这里保留一层「非 Uint8Array 就用它构造」的兜底：旧版主进程或某些
    // 序列化路径下仍可能拿到数字数组，直接 TextDecoder.decode 会抛类型错误。
    const bytes = payload.body instanceof Uint8Array ? payload.body : new Uint8Array(payload.body)
    return JSON.parse(new TextDecoder().decode(bytes)) as T
  }
  const qs = new URLSearchParams(params)
  const res = await withTimeout(fetch(`/api/music?${qs.toString()}`))
  return (await res.json()) as T
}
