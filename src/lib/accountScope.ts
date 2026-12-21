// 账号数据隔离层：所有「属于某个人的」本地数据都带账号作用域。
//
// 为什么需要它：登出只清云端会话，本地存档一直是同一份。结果就是
// A 退出、B 登录之后，B 看到的是 A 的收藏、B 的听歌时长会基于 A 的本地统计
// 往上叠加 —— 既是隐私问题，也直接把统计数据算错了。
//
// 做法：key 加后缀。
//   未登录        guaq.stats
//   登录 uid=123  guaq.stats@123
//
// 为什么用「切作用域后整页 reload」而不是运行时热切换：
// 这些数据散在十几个模块的模块级状态里（playerState、playStats 的活跃计时、
// 各种偏好 store），运行时逐个重灌必然漏掉某处，表现为「切了账号还有上个账号的
// 残留」。reload 一次几十毫秒，只在登录/登出/换号时发生，换来的是「绝对干净」。
//
// 注意：`guaq.scope` 自身**不能**带作用域，否则会自我递归。
import { mergeClaimValue } from './claimMerge'

const SCOPE_KEY = 'guaq.scope'

/** 未登录时使用的桶名 */
export const LOCAL_SCOPE = 'local'

let cached: string | null = null

/** 当前账号作用域（uid 或 'local'）。模块级缓存 —— 切换作用域后我们整页 reload，缓存不会过期 */
export function currentScope(): string {
  if (cached !== null) return cached
  try {
    cached = localStorage.getItem(SCOPE_KEY) || LOCAL_SCOPE
  } catch {
    // 隐私模式 / 存储被禁：退化为单桶，功能不至于整体崩掉
    cached = LOCAL_SCOPE
  }
  return cached
}

/** 是否有账号作用域（即已登录） */
export function hasAccountScope(): boolean {
  return currentScope() !== LOCAL_SCOPE
}

/**
 * 给一个 storage key 加上当前作用域。
 * 未登录时原样返回，这样老用户的存档不需要迁移也能继续用。
 */
export function scopedKey(base: string): string {
  const scope = currentScope()
  return scope === LOCAL_SCOPE ? base : `${base}@${scope}`
}

/**
 * 切换作用域（仅写入标记，不负责 reload）。
 * @param uid 账号 uid；传 null 表示回到未登录桶
 */
export function setScope(uid: string | null): void {
  try {
    if (uid) localStorage.setItem(SCOPE_KEY, uid)
    else localStorage.removeItem(SCOPE_KEY)
  } catch {
    /* 存不下就维持原样，至少不会把数据写乱 */
  }
  cached = null
}

/** 本次运行是否已经做过一次「登录后认领本地数据」，避免重复拷贝 */
export const CLAIM_FLAG = 'guaq.scope.claimed'

/**
 * 登录后把未登录桶里的数据「认领」到账号桶（**复制/合并，不删除原数据**）。
 *
 * 场景：用户装好播放器先用了一阵（未登录），后来才注册账号。
 * 那些听歌历史与收藏理应归到他名下，否则登录瞬间统计就「清零」了。
 *
 * 只复制目标桶里**还不存在**的 key：如果账号桶已经有数据（换台设备登录过），
 * 不去覆盖它 —— 认领是为了补齐，不是为了让本机数据赢。
 *
 * **换账号绝不认领**：CLAIM_FLAG 记录上次认领的 uid，标记属于别的账号时直接返回 0。
 * 早期版本按 uid 判断（同一台电脑每换一个账号就认领一次，A 未登录期间听的历史会被
 * 复制进 B 的账号）；后来改成「每台设备只认领一次、不区分 uid」，又导致同一账号
 * 退出/会话失效/离线使用期间写进未登录桶的新数据再也回不到账号仓。现行规则介于两者：
 *   · 标记为空（首次登录）→ 只复制账号桶缺失的 key；
 *   · 标记是**同一个 uid** → 视为「再次认领」：缺失的 key 照常复制，已存在的
 *     favorites/playlists/stats/queue 做只增不减的合并（收集/歌单并集、统计按天按
 *     曲目取大、队列仅在账号桶为空时复制），其余 key 仍只补缺失、不覆盖；
 *   · 标记是**别的 uid** → 仍返回 0，不把上一个人的数据带过去。
 *
 * 幂等：两份数据一致时合并不产生任何变更，返回 0（不写盘）。
 *
 * @returns 实际复制/合并的 key 数量（0 表示没有变化）
 */
export function claimLocalData(uid: string): number {
  try {
    const claimedBy = localStorage.getItem(CLAIM_FLAG)
    // 标记属于别的账号：保持「换账号不带走前一个人数据」的隔离，不认领
    if (claimedBy !== null && claimedBy !== uid) return 0
    const reClaim = claimedBy === uid
    const bases: string[] = []
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)
      // 只认领业务 key：跳过作用域标记、认领标记本身，以及已经带作用域的 key
      if (!k || !k.startsWith('guaq.')) continue
      if (k === SCOPE_KEY || k === CLAIM_FLAG) continue
      if (k.includes('@')) continue
      bases.push(k)
    }
    let changed = 0
    for (const base of bases) {
      const target = `${base}@${uid}`
      const value = localStorage.getItem(base)
      if (value === null) continue
      const existing = localStorage.getItem(target)
      if (existing === null) {
        localStorage.setItem(target, value)
        changed++
        continue
      }
      // 首次认领：账号桶已有就不覆盖（与旧行为一致）。
      // 同账号再次认领：只对支持合并的 key 做「只增不减」合并，其余仍不动。
      if (!reClaim) continue
      const merged = mergeClaimValue(base, existing, value)
      if (merged !== null) {
        localStorage.setItem(target, merged)
        changed++
      }
    }
    if (claimedBy === null) localStorage.setItem(CLAIM_FLAG, uid)
    return changed
  } catch {
    return 0
  }
}
