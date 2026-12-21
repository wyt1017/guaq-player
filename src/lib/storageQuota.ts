// localStorage 配额应急：写不进去时只释放「可重建的缓存」，绝不碰用户资产。
//
// 背景（数据丢失审计 R-03 / R-04）：
// 听歌统计、收藏、歌单、队列在配额满时原先只打一条 warn，甚至先删掉
// `.corrupt` 损坏备份原件腾位置 —— 前者让用户的新增记录静默丢失，后者把
// 唯一可人工恢复的原档弄丢。这里统一成一条保守策略：
//   1. 先按原样写；写不进去才开始释放缓存；
//   2. 只释放能重新生成/重新拉取的缓存（并且从最不疼的开始），
//      统计/收藏/歌单/队列/偏好/负反馈/搜索历史等用户资产一律不在此列；
//   3. 每释放一个就立刻重试写入，成功即停，尽量少清缓存。
import { scopedKey } from './accountScope'

/**
 * 可安全重建的缓存键（按「丢了最不疼」排序）。
 *
 * - `guaq.daily.salt`：旧版每日推荐随机盐，现行代码已不读取（见 dailyRecommend.ts 注释）
 * - `guaq.stats.coverMiss`：补封面失败记录（按账号分仓），丢了只多试几次
 * - `guaq.daily.playable`：可播性缓存，7 天 TTL，丢了下次生成会重新探测
 * - `guaq.daily.lists`：榜单缓存，丢了会重新拉榜（会多一点网络请求，但仍是缓存）
 * - `guaq.daily.v2`：每日推荐当日快照，丢了会按当天重新生成
 *
 * 注意：`guaq.daily.dislikes` / `guaq.daily.recent` 属于用户数据/排除记录，
 * 不放进这里；统计、收藏、歌单、队列、偏好同样绝不放进这里。
 */
export function rebuildableCacheKeys(): string[] {
  return [
    'guaq.daily.salt',
    scopedKey('guaq.stats.coverMiss'),
    'guaq.daily.playable',
    'guaq.daily.lists',
    'guaq.daily.v2',
  ]
}

/**
 * 尝试写入 localStorage；首次失败时逐个释放可重建缓存并重试。
 *
 * @returns 是否最终写入成功（失败时调用方负责暂存内存/提示用户，不得删用户数据）
 */
export function writeWithQuotaFallback(storageKey: string, body: string): boolean {
  try {
    localStorage.setItem(storageKey, body)
    return true
  } catch {
    /* 走缓存释放重试 */
  }
  const freed: string[] = []
  for (const cacheKey of rebuildableCacheKeys()) {
    if (cacheKey === storageKey) continue
    try {
      if (localStorage.getItem(cacheKey) === null) continue
      localStorage.removeItem(cacheKey)
      freed.push(cacheKey)
    } catch {
      continue
    }
    try {
      localStorage.setItem(storageKey, body)
      console.warn(
        `[dbg] localStorage 配额不足：已释放可重建缓存 ${freed.join(', ')} 后写入 ${storageKey}`,
      )
      return true
    } catch {
      /* 继续释放下一个缓存 */
    }
  }
  if (freed.length > 0) {
    console.warn(
      `[dbg] localStorage 配额不足：已释放可重建缓存 ${freed.join(', ')}，仍无法写入 ${storageKey}`,
    )
  }
  return false
}
