// 歌词模块（重构 P1 步骤 3）。
//
// 从 usePlayer.ts 抽出：LRC 解析（纯函数，零依赖）与歌词拉取（依赖 transport）。
// 上层（usePlayer 的 loadAndPlay）只调用 fetchLyrics，不再感知 LRC 文本格式与容错细节。
import { musicJson, MUSIC_TOKEN } from './transport'
import type { LyricLine, MusicSource } from './types'

/**
 * 解析 LRC 文本。支持一行多时间标签（如 `[00:12.34][01:20.00]词`）、
 * `[mm:ss]` 与 `[mm:ss.xxx]` 两种小数分隔，按时间升序返回。
 */
export function parseLyric(lrc: string): LyricLine[] {
  const lines: LyricLine[] = []
  const tag = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g
  for (const raw of lrc.split('\n')) {
    const times: number[] = []
    tag.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = tag.exec(raw))) {
      const frac = (m[3] ?? '0').padEnd(3, '0').slice(0, 3)
      times.push(Number(m[1]) * 60 + Number(m[2]) + Number(frac) / 1000)
    }
    const text = raw.replace(/\[[^\]]*\]/g, '').trim()
    if (!text || times.length === 0) continue
    for (const t of times) lines.push({ time: t, text })
  }
  return lines.sort((a, b) => a.time - b.time)
}

/** 拉取歌词；失败（网络/上游无词）静默回退空数组，由界面显示「暂无歌词」 */
export async function fetchLyrics(
  id: number | string,
  source: MusicSource = 'netease',
): Promise<LyricLine[]> {
  try {
    const json = await musicJson<{ lyric?: string }>({
      server: source,
      type: 'lrc',
      id: String(id),
      token: MUSIC_TOKEN,
    })
    return parseLyric(json.lyric ?? '')
  } catch {
    return []
  }
}
