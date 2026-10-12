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

// 音乐 API 访问令牌（与服务端一致，url/lrc 接口校验用）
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
    // 主进程把响应体降成逐字节数组跨进程传递（音频级大对象才致命，JSON 很小），
    // 这里还原成字符串再解析。
    return JSON.parse(new TextDecoder().decode(new Uint8Array(payload.body))) as T
  }
  const qs = new URLSearchParams(params)
  const res = await withTimeout(fetch(`/api/music?${qs.toString()}`))
  return (await res.json()) as T
}
