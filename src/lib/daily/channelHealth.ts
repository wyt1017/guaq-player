// 通道健康熔断（纯函数 + 持久缓存，零 React）。
//
// 为什么需要：四条召回通道（similar/genre/familiar/explore）里，只要某一条持续空转，
// `rankCandidates` 就会把它该占的位置借给别的通道，最典型的是「相似通道一直坏，
// 10 个相似位全被熟悉通道吃掉 → 整批变成同一批熟人」。1.12.0 之前没有记录「某通道
// 连续多少天召回为 0」，每次生成都从零开始，坏通道永远占着配额、好通道永远被挤。
//
// 这里记录每个通道「连续 0 召回的天数」，超过阈值后衰减其配额权重，把配额让给健康通道；
// 通道恢复（某天召回 > 0）则立刻复位。缓存只影响配额分配，不参与任何硬过滤。
//
// 数据落在 localStorage（`guaq.daily.channelHealth`），是纯派生数据，损坏/丢失时
// 退化为「全权重 1」，不影响生成正确性。
import type { CandidateSource } from '../recommend'

const LS_KEY = 'guaq.daily.channelHealth'
/** 连续 0 召回多少天开始熔断（衰减权重） */
export const MELT_THRESHOLD = 2
/** 每次熔断的权重衰减系数（等比递减，最低到 MIN_WEIGHT） */
const DECAY = 0.5
/** 熔断后权重的下限：即使长期坏也不归零，留一口气等恢复 */
const MIN_WEIGHT = 0.25

export interface ChannelHealthState {
  /** `${source}` → 连续 0 召回的天数（用于日志与判定，不直接参与衰减计算） */
  consecutiveZero: Partial<Record<CandidateSource, number>>
  /** 上次写缓存的日期（localDayKey），用于「跨天才累加」 */
  lastDay: string
}

function emptyState(): ChannelHealthState {
  return { consecutiveZero: {}, lastDay: '' }
}

function readState(): ChannelHealthState {
  try {
    const raw = localStorage.getItem(LS_KEY)
    if (!raw) return emptyState()
    const p = JSON.parse(raw) as Partial<ChannelHealthState>
    if (!p || typeof p !== 'object') return emptyState()
    const cz: Partial<Record<CandidateSource, number>> = {}
    if (p.consecutiveZero && typeof p.consecutiveZero === 'object') {
      for (const [k, v] of Object.entries(p.consecutiveZero)) {
        if (typeof v === 'number' && v > 0) cz[k as CandidateSource] = v
      }
    }
    return { consecutiveZero: cz, lastDay: typeof p.lastDay === 'string' ? p.lastDay : '' }
  } catch {
    return emptyState()
  }
}

function writeState(s: ChannelHealthState): void {
  try {
    localStorage.setItem(LS_KEY, JSON.stringify(s))
  } catch {
    /* 配额/隐私模式：熔断状态可重建，放弃即可 */
  }
}

/**
 * 记录一批生成后各通道的召回结果，更新熔断状态。
 *
 * @param day      本次生成所在日期（localDayKey）
 * @param recalls  各通道本次召回到的候选数
 */
export function updateChannelHealth(
  day: string,
  recalls: Partial<Record<CandidateSource, number>>,
): void {
  const s = readState()
  // 跨天：新的一天从当前计数继续（不是清零——清零会让「隔天坏」永远达不到阈值）
  // 非跨天（同一天多次换一批）：不累加，只覆盖为「本次是否 0」，避免换一批把计数刷爆
  const sameDay = s.lastDay === day
  const next: Partial<Record<CandidateSource, number>> = { ...s.consecutiveZero }
  for (const src of Object.keys(recalls) as CandidateSource[]) {
    const got = recalls[src] ?? 0
    if (got > 0) {
      next[src] = 0 // 恢复即复位
    } else if (sameDay) {
      // 同一天连续换一批都 0，保持当前计数（不累加、不清零）
    } else {
      next[src] = (s.consecutiveZero[src] ?? 0) + 1
    }
  }
  writeState({ consecutiveZero: next, lastDay: day })
}

/**
 * 取某通道当前的有效配额权重（0.25~1）。
 *
 * 连续 0 召回 ≥ MELT_THRESHOLD 天时，权重按 DECAY 等比衰减，最低 MIN_WEIGHT。
 * 权重用于 `getDailyRecommend` 里对 DAILY_QUOTA 做缩放（坏通道让配额、好通道补足）。
 */
export function channelWeight(src: CandidateSource): number {
  const zero = readState().consecutiveZero[src] ?? 0
  if (zero < MELT_THRESHOLD) return 1
  return Math.max(MIN_WEIGHT, Math.pow(DECAY, zero - MELT_THRESHOLD + 1))
}

/** 调试/自检用：清空熔断状态 */
export function clearChannelHealth(): void {
  try {
    localStorage.removeItem(LS_KEY)
  } catch {
    /* ignore */
  }
}

/** 调试/自检用：读原始连续 0 计数 */
export function channelZeroDays(src: CandidateSource): number {
  return readState().consecutiveZero[src] ?? 0
}
