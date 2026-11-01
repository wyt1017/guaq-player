// 听歌时长的云端上报。
//
// 上报的是「当日累计」而不是「增量」：云端按 (user_id, day) 主键 upsert 覆盖，
// 同一个值传多少次结果都一样。这是**幂等**的关键 —— 断网恢复、定时器重叠、
// 手动点同步、切换页面重复触发，都不会把时长算成两倍。
//
// 已知限制（有意为之，不是遗漏）：
//   同一账号在两台设备上同时听歌时，两边各自上报「自己这一天的累计」，
//   后到的覆盖先到的，当天数字会以最后上报的那台为准。
//   要彻底解决需要服务端做 GREATEST 合并（SQL 函数 + RPC），
//   但那要额外验证 RLS 与函数授权，属于第二阶段的事。
//   在这里选择覆盖而不是累加，是因为「少算一点」远好于「算成两倍」。
//
// 节流：签名（日期+秒数+次数+曲目数）没变就不发。播放器长时间挂在后台时，
// 一天能省掉上百次无意义请求，而免费环境每月只有 15 万次数据库调用额度。
import { useCallback, useEffect, useRef, useState } from 'react'
import { cloudBridge } from '../lib/cloud'
import { getAllDailyRows, getTodayRow, getTodayTopSongs } from '../lib/playStats'
import { scopedKey } from '../lib/accountScope'

/**
 * 定时上报间隔：5 分钟。
 *
 * 为什么不是 60 秒：免费环境每月 15 万次数据库调用，60 秒一次单人就吃掉
 * 4.3 万次/月 —— 几个人一起用就会撞上限，而这条链路停掉是静默的
 * （用户只看到「上报失败」）。5 分钟把占用降到 ~8600 次/月，够十来人用。
 *
 * 代价是后台看到的「今日时长」最多滞后 5 分钟。用两个补偿点换回来：
 * 切到后台/最小化时补报一次（见下面的 visibilitychange），
 * 以及账号面板里的「立即同步时长」手动按钮。
 */
const PUSH_INTERVAL_MS = 5 * 60_000

/** 历史回填标记（按账号分仓存储）：只用来省掉重复请求，不是正确性依赖 */
const BACKFILL_FLAG = 'guaq.cloud.backfilled'

export interface CloudSyncState {
  /** 最近一次成功上报的时间戳 */
  lastPushAt: number | null
  /** 最近一次失败的中文原因（成功后清空） */
  lastError: string | null
}

export interface CloudSyncOptions {
  loggedIn: boolean
  /** 收藏首数：随每日上报一起写进资料行，后台用于统计 */
  favoritesCount?: number
  /** 歌单个数 */
  playlistsCount?: number
}

export function useCloudSync({
  loggedIn,
  favoritesCount = 0,
  playlistsCount = 0,
}: CloudSyncOptions) {
  const [state, setState] = useState<CloudSyncState>({ lastPushAt: null, lastError: null })
  const lastSig = useRef('')
  const busy = useRef(false)

  const pushNow = useCallback(
    async (force = false) => {
      if (!loggedIn) return
      const bridge = cloudBridge()
      if (!bridge) return
      // 同一时刻只允许一个上报在飞：定时器与「切后台」可能同时触发
      if (busy.current) return

      const row = getTodayRow()
      const sig = `${row.day}|${row.seconds}|${row.plays}|${row.songs}`
      if (!force && sig === lastSig.current) return

      busy.current = true
      try {
        const res = await bridge.pushDaily({
          ...row,
          // 只传前 10 首：云端存的是「各用户前 10 的并集」，不是全量曲目明细
          topSongs: getTodayTopSongs(10),
        })
        if (res.ok) {
          lastSig.current = sig
          setState({ lastPushAt: Date.now(), lastError: null })
        } else {
          // 失败不改签名：下次定时器会重试同一个值
          setState((s) => ({ ...s, lastError: res.error ?? '上报失败' }))
        }
      } catch (e) {
        setState((s) => ({ ...s, lastError: e instanceof Error ? e.message : '上报失败' }))
      } finally {
        busy.current = false
      }
    },
    [loggedIn],
  )

  useEffect(() => {
    if (!loggedIn) {
      lastSig.current = ''
      return
    }
    // 登录后立刻补一次：否则刚登录的两小时里后台看不到任何数据
    void pushNow(true)
    const timer = setInterval(() => void pushNow(), PUSH_INTERVAL_MS)
    // 切到后台/最小化时补一次：Electron 后台会节流定时器，
    // 只靠 setInterval 会让「听了一小时然后最小化」的时长迟迟不上报
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') void pushNow()
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [loggedIn, pushNow])

  /**
   * 收藏数 / 歌单数单独走资料行，且只在变化时推一次。
   *
   * 为什么不塞进每日上报：它们是「当前状态」而不是「当天累计」，
   * 每天一行的表放不下；而放进资料行后，后台的用户列表可以直接读，
   * 不必去解析每个人那份可能根本没备份过的 guaq_blobs。
   */
  useEffect(() => {
    if (!loggedIn) return
    const bridge = cloudBridge()
    if (!bridge) return
    // 防抖：连续收藏/取消收藏时不要每次都打一次接口
    const timer = setTimeout(() => {
      void bridge.pushProfile({ favoritesCount, playlistsCount })
    }, 2000)
    return () => clearTimeout(timer)
  }, [loggedIn, favoritesCount, playlistsCount])

  /**
   * 历史回填：把本地已有的每一天批量推到云端。
   *
   * 为什么需要用户手动触发一次、而且还要自动跑一次：日常上报只传「今天」，
   * 登录之前的历史永远上不了云。用户用了三个月再登录，后台的「近 30 天」
   * 其实只有登录之后那几天 —— 这个落差双方都看不见，只能主动补。
   *
   * 幂等：按 (user_id, day) 覆盖写，重复执行只会写入同样的值。
   */
  const backfillNow = useCallback(async () => {
    const bridge = cloudBridge()
    if (!bridge?.backfill) return { ok: false as const, error: '当前环境不支持云端操作' }
    const rows = getAllDailyRows(180)
    if (!rows.length) return { ok: true as const, uploaded: 0 }
    const res = await bridge.backfill(rows)
    if (!res.ok) return { ok: false as const, error: res.error ?? '回填失败' }
    try {
      localStorage.setItem(scopedKey(BACKFILL_FLAG), String(rows.length))
    } catch {
      /* 标记写不进去只是下次会再跑一遍，无副作用 */
    }
    // 让下一次定时上报重新计算签名（回填改了云端数据，但本地签名不变）
    lastSig.current = ''
    setState((s) => ({ ...s, lastPushAt: Date.now(), lastError: null }))
    return { ok: true as const, uploaded: res.data?.uploaded ?? rows.length }
  }, [])

  // 登录后自动回填一次（每个账号在每台设备上只跑一次）
  useEffect(() => {
    if (!loggedIn) return
    // 读取标记失败（隐私模式）时直接不跑，避免每次都尝试回填
    let done: boolean
    try {
      done = localStorage.getItem(scopedKey(BACKFILL_FLAG)) !== null
    } catch {
      return
    }
    if (done) return
    void backfillNow()
  }, [loggedIn, backfillNow])

  return { ...state, pushNow, backfillNow }
}
