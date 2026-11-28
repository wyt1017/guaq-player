// 「播放失败 → 换一首」的纯函数部分（零 IO，可单测）。
//
// 分工：
//   - 这里只决定「用哪首替补」，不改任何存储、不发请求；
//   - 调用方（dailyRecommend.swapFailedSong）负责读快照、写缓存、落盘。
//
// 为什么替补要避开「同一歌手」：一首歌取不到源，往往不是这一首的问题——
// 同专辑/同版权方的歌通常一起失效。用同一个歌手的另一首补位，很可能立刻再失败一次，
// 用户会连着看到两次「已跳过」。所以优先挑别的歌手。
import { keyOf } from '../../hooks/player/types'
import type { Song } from '../../hooks/player/types'
import { titleArtistKey } from '../recommend'
import { splitArtists } from '../playStats'

export interface SwapOutcome {
  /** 换过之后的当日列表 */
  songs: Song[]
  /** 换过之后的替补队列（被用掉的那首已移除） */
  reserve: Song[]
  /** 被换下去的（取不到源的）那首 */
  removed: Song
  /** 补上来的那首 */
  added: Song
}

/**
 * 在 `songs` 里把 `failKey` 那首换成替补。
 *
 * @param songs     当前列表
 * @param reserve   替补队列（生成时多排出来的 20 首）
 * @param failKey   `${source}:${id}`
 * @param isBad     判定「已知取不到源」的谓词（注入，便于测试时不碰 localStorage）
 * @returns 换成功返回结果；找不到这首 / 没有可用替补 → null
 */
export function planSwap(
  songs: Song[],
  reserve: Song[],
  failKey: string,
  isBad: (key: string) => boolean,
  isPartial?: (key: string) => boolean,
): SwapOutcome | null {
  const idx = songs.findIndex((s) => keyOf(s) === failKey)
  if (idx < 0) return null
  const failed = songs[idx]

  // 已经在列表里的歌（按 id 与「歌名+歌手」双键）不能再补进来
  const inList = new Set<string>()
  for (const s of songs) {
    inList.add(keyOf(s))
    inList.add(titleArtistKey(s.name, s.artists))
  }

  const failedArtists = new Set(
    splitArtists(failed.artists || '').map((a) => a.trim().toLowerCase()),
  )
  const usable = reserve.filter((s) => {
    const k = keyOf(s)
    if (inList.has(k)) return false
    if (inList.has(titleArtistKey(s.name, s.artists))) return false
    if (isBad(k)) return false
    return true
  })
  if (usable.length === 0) return null

  // 有完整版可选时，不拿「只有试听」的替补顶上：换歌的目的是让用户能完整听一首，
  // 换成另一个 30 秒片段等于什么都没解决。只有全都只有试听时，才退而求其次。
  if (isPartial) {
    const full = usable.filter((s) => !isPartial(keyOf(s)))
    if (full.length > 0) usable.splice(0, usable.length, ...full)
  }

  // 优先「不同歌手」；实在没有才退回第一个可用项
  const differentArtist =
    usable.find((s) => {
      const names = splitArtists(s.artists || '').map((a) => a.trim().toLowerCase())
      return names.every((n) => !failedArtists.has(n))
    }) ?? usable[0]

  const nextSongs = songs.slice()
  nextSongs[idx] = differentArtist
  const nextReserve = reserve.filter((s) => keyOf(s) !== keyOf(differentArtist))
  return { songs: nextSongs, reserve: nextReserve, removed: failed, added: differentArtist }
}
