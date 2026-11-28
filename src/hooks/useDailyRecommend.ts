// 每日推荐的 React 绑定：只负责「什么时候取 / 取的状态 / 跨零点换批」。
//
// 生成逻辑全在 `lib/dailyRecommend.ts`，这里不写任何业务判断——包括
// 「今天要不要重建」也由 lib 的缓存决定，本 hook 只把日期变更这件事通知过去。
//
// 两条硬约束（本项目 eslint 启用 react-hooks 新规则）：
//   1. 渲染期不得写 ref（`ref.current = x` 必须放进 effect）；
//   2. effect 体内不得同步 setState —— 否则首帧渲染后立刻级联重渲一轮。
// 因此状态机这样安排：初始 `status='loading'` 由 useState 直接给出，
// 挂载期的 load 只做「await 之后」的状态写入；`loading`/错误清空这类同步置位
// 只出现在事件处理器（refresh / reload）里。
import { useCallback, useEffect, useRef, useState } from 'react'
import type { Song } from './player/types'
import { getDailyRecommend, swapFailedSong } from '../lib/dailyRecommend'
import type { DailySnapshot } from '../lib/dailyRecommend'
import { localDayKey } from '../lib/playStats'
import { onPlayFailure } from '../lib/playEvents'

export type DailyStatus = 'loading' | 'ready' | 'error'

export interface DailyState {
  status: DailyStatus
  snapshot: DailySnapshot | null
  /** 点「换一批」时的进行中标记（与首次 loading 区分：此时旧列表仍显示） */
  refreshing: boolean
  error: string
  /** 换一批：同一天内换一个 salt 重新召回 */
  refresh: () => void
  /** 重新加载（失败重试用；当天缓存仍存在时直接命中缓存） */
  reload: () => void
  /**
   * 「某首播不了，已换成另一首」的瞬时提示（4 秒后自动消失）。
   *
   * 与 `error` 分开：这不是错误态——批次本身是好的，只是其中一首被替换了。
   * 用红色错误条会把一次正常的自我修复渲染成「日推出了问题」。
   */
  swapNotice: string
}

/** 跨天检测的轮询间隔：日推不需要精确到毫秒，1 分钟够用且几乎无成本 */
const DAY_CHECK_MS = 60_000

/** 生成超时：正常 1~3 秒，超过这个值视为某个上游环节挂住 */
const TIMEOUT_MS = 30_000

/**
 * @param favorites 收藏曲目（参与画像种子）。由调用方从 playerState 传入，
 *                  本 hook 不自己订阅播放器，避免与 DailyPage 的 usePlayer 重复渲染。
 */
export function useDailyRecommend(favorites: Song[]): DailyState {
  const [snapshot, setSnapshot] = useState<DailySnapshot | null>(null)
  const [status, setStatus] = useState<DailyStatus>('loading')
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState('')
  const [swapNotice, setSwapNotice] = useState('')
  /** 换歌提示的自动消失定时器：连续几首失败时要重置，卸载时要清 */
  const swapTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  // 序号守卫：切页/卸载后回来的迟到响应不能覆盖新状态
  const seq = useRef(0)
  // 挂载期并发去重：StrictMode 下 effect 会双执行，不拦会打两倍上游请求
  const inflight = useRef<Promise<DailySnapshot> | null>(null)
  // 收藏用 ref 传递：收藏变化不应该触发重新生成（当天的批次是固定的），
  // 只在下次「换一批 / 跨天」时才吃到最新收藏
  const favRef = useRef(favorites)
  const snapRef = useRef<DailySnapshot | null>(null)

  useEffect(() => {
    favRef.current = favorites
  }, [favorites])

  useEffect(() => {
    snapRef.current = snapshot
  }, [snapshot])

  /**
   * 真正的取数。**不做任何同步 setState**：所有状态写入都在 await 之后。
   * 失败时若已有旧批次则保留列表（只提示错误），否则进错误态。
   *
   * 并发去重必须「复用同一个 Promise 并一起 await」，不能「看到在飞就直接 return」：
   * StrictMode 下 effect 会执行两次，若第二次直接 return，则第一次的 await 结果会
   * 因序号守卫（my !== seq.current）被丢弃，而第二次什么都没发 —— 界面永远停在
   * 「正在生成今日推荐…」（实测就是这个「等半分钟没反应」）。
   */
  const load = useCallback(async (force: boolean) => {
    const my = ++seq.current

    let p: Promise<DailySnapshot>
    if (!force && inflight.current) {
      p = inflight.current
    } else {
      p = getDailyRecommend(favRef.current, force)
      if (!force) inflight.current = p
    }

    // 超时兜底：上游 6 个榜 + 5 次搜索，正常 1~3 秒；超过 30 秒一定是某个环节挂住了，
    // 与其无限转圈，不如给出可点的「重试」。
    let timer: ReturnType<typeof setTimeout> | undefined
    const guarded = Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('daily-timeout')), TIMEOUT_MS)
      }),
    ])

    try {
      const snap = await guarded
      if (my !== seq.current) return
      setSnapshot(snap)
      setStatus('ready')
      setError('')
    } catch (e) {
      if (my !== seq.current) return
      const msg = String((e as Error)?.message ?? e)
      setError(
        msg === 'daily-empty'
          ? '暂时没有可推荐的歌曲'
          : msg === 'daily-timeout'
            ? '生成超时，检查网络后重试'
            : '生成失败，检查网络后重试',
      )
      // 已有旧批次：保留列表，只在头部提示；否则整体进错误态
      setStatus(snapRef.current ? 'ready' : 'error')
    } finally {
      if (timer) clearTimeout(timer)
      if (inflight.current === p) inflight.current = null
      if (my === seq.current) setRefreshing(false)
    }
  }, [])

  useEffect(() => {
    void load(false)
  }, [load])

  // 跨零点自动换批：应用常驻整夜时，第二天打开应看到新一批而不是昨天的
  useEffect(() => {
    const timer = setInterval(() => {
      const cur = snapRef.current
      if (cur && cur.day !== localDayKey()) {
        console.debug('[dbg] 日推检测到跨天，重新生成')
        void load(false)
      }
    }, DAY_CHECK_MS)
    return () => clearInterval(timer)
  }, [load])

  /**
   * 播放失败 → 换歌。
   *
   * 订阅而不是让播放器回调：`engine.ts` 不认识日推，只广播「这个 key 取不到源」；
   * 换谁、换不换，由这里根据当日批次决定。
   * 事件可能来自用户手动搜到的歌（不在批次里）——`swapFailedSong` 会只记缓存、返回 null，
   * 这里不必预先判断。
   */
  useEffect(() => {
    return onPlayFailure((e) => {
      // 不判 snapRef.current：批次还没加载完时也要把「这首播不了」记下来，
      // swapFailedSong 内部在没有缓存时只写缓存、返回 null。
      const r = swapFailedSong(e.key, e.reason)
      if (!r) return
      setSnapshot(r.snapshot)
      // 用歌名而不是 key：用户只认识曲名
      setSwapNotice(`《${r.removed.name}》没有可用音源，已换成《${r.added.name}》`)
      if (swapTimer.current) clearTimeout(swapTimer.current)
      swapTimer.current = setTimeout(() => {
        swapTimer.current = null
        setSwapNotice('')
      }, 4000)
    })
  }, [])

  // 卸载时清掉提示定时器（否则是在已卸载组件上 setState）
  useEffect(
    () => () => {
      if (swapTimer.current) clearTimeout(swapTimer.current)
    },
    [],
  )

  const refresh = useCallback(() => {
    setRefreshing(true)
    setError('')
    void load(true)
  }, [load])

  const reload = useCallback(() => {
    setStatus('loading')
    setError('')
    void load(false)
  }, [load])

  return { status, snapshot, refreshing, error, refresh, reload, swapNotice }
}
