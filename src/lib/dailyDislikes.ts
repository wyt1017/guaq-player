// 日推负反馈存储：用户点「不喜欢」的歌，下次日推不再出现。
//
// 设计要点：
//   1. 存 titleArtistKey（归一化曲名+歌手集合），不是 song id——
//      同一首歌在网易云/QQ/酷狗的 id 不同，按 id 排除会漏。
//   2. 带过期时间：30 天后自动失效，避免无限增长，也让用户的口味随时间自然迁移。
//   3. 只影响日推召回，不影响搜索/排行——用户主动搜这首歌还是能听到。
//
// 与 playStats 的「已听过」排除集（buildExclusion）是并列关系：
// 一个是「我听过了，别再推」，一个是「我不喜欢，别再推」。
import { titleArtistKey } from './recommend'
import type { Song } from '../hooks/player/types'

const LS_DISLIKES = 'guaq.daily.dislikes'

/** 负反馈过期时间：30 天 */
const DISLIKE_TTL_MS = 30 * 24 * 60 * 60 * 1000

interface DislikeEntry {
  /** 归一化曲名+歌手键（与 buildExclusion 同口径） */
  key: string
  /** 记录时间戳 */
  at: number
}

/** 读取所有未过期的负反馈条目 */
function readAll(): DislikeEntry[] {
  try {
    const raw = localStorage.getItem(LS_DISLIKES)
    if (!raw) return []
    const arr = JSON.parse(raw) as unknown
    if (!Array.isArray(arr)) return []
    return arr.filter(
      (e): e is DislikeEntry =>
        typeof e === 'object' &&
        e !== null &&
        typeof (e as DislikeEntry).key === 'string' &&
        typeof (e as DislikeEntry).at === 'number',
    )
  } catch {
    return []
  }
}

/** 写入全部条目（顺带清掉过期的） */
function writeAll(entries: DislikeEntry[]): void {
  try {
    localStorage.setItem(LS_DISLIKES, JSON.stringify(entries))
  } catch {
    // 配额问题：负反馈可重建，丢掉不影响核心功能
    try {
      localStorage.removeItem(LS_DISLIKES)
    } catch {
      /* ignore */
    }
  }
}

/**
 * 记录一条负反馈。
 *
 * 幂等：同一首歌重复点不会重复记录，只更新时间戳。
 */
export function addDislike(song: Song): void {
  const key = titleArtistKey(song.name, song.artists)
  const now = Date.now()
  const entries = readAll().filter((e) => now - e.at < DISLIKE_TTL_MS)
  // 去重：已存在就更新时间戳
  const existing = entries.findIndex((e) => e.key === key)
  if (existing >= 0) {
    entries[existing]!.at = now
  } else {
    entries.push({ key, at: now })
  }
  writeAll(entries)
}

/**
 * 取所有未过期的负反馈键集合，供日推召回时加入排除集。
 *
 * 与 buildExclusion 的返回值同构（都是 titleArtistKey 集合），
 * 直接 union 进排除集即可。
 */
export function getDislikedKeys(): Set<string> {
  const now = Date.now()
  const all = readAll()
  const fresh = all.filter((e) => now - e.at < DISLIKE_TTL_MS)
  // 懒清理：读的时候顺手把过期条目抹掉，不用定时器。
  // （注意别写成「对已过滤的数组再过滤一次再比长度」——那样两次结果必然同长，
  //   条件恒假，过期条目永远清不掉。）
  if (fresh.length !== all.length) writeAll(fresh)
  return new Set(fresh.map((e) => e.key))
}
