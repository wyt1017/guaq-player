// 听歌时长的云端上报。
//
// 上报的是「当日累计」而不是「增量」：云端按 (user_id, day) 主键 upsert 覆盖，
// 同一个值传多少次结果都一样。这是**幂等**的关键 —— 断网恢复、手动点同步、
// 重复触发、启动补报，都不会把时长算成两倍。
//
// 已知限制（有意为之，不是遗漏）：
//   同一账号在两台设备上同时听歌时，两边各自上报「自己这一天的累计」，
//   后到的覆盖先到的，当天数字会以最后上报的那台为准。
//   要彻底解决需要服务端做 GREATEST 合并（SQL 函数 + RPC），
//   但那要额外验证 RLS 与函数授权，属于第二阶段的事。
//   在这里选择覆盖而不是累加，是因为「少算一点」远好于「算成两倍」。
//
// 节流：签名（日期+秒数+次数+曲目数）没变就不发 —— 手动连点「立即同步」也只会发一次。
// 注意：真正的开销不是「请求次数」而是「唤醒数据库的次数」，所以自动上报只剩启动那一次。
import { useCallback, useEffect, useRef, useState } from 'react'
import { cloudBridge } from '../lib/cloud'
import { getAllDailyRows, getTodayRow } from '../lib/playStats'
import { scopedKey } from '../lib/accountScope'

/**
 * 上报策略：**只在应用启动时报一次，完全没有定时器**（2026-11 二次调整）。
 *
 * 为什么把定时器整个拿掉：
 *   云开发改成资源点计费后，实测成本几乎全是「实例冷启动」——
 *   每次唤醒约 340 核秒 ≈ **32 点**，跟这一次传了几行数据完全无关
 *   （库里只有 17 行照样这个价）。所以「多久报一次」等于「一天唤醒几次」。
 *   原来 5 分钟一次时，一个人一天听 2 小时就是 24 次唤醒 ≈ 768 点，
 *   一个月 3000 点的免费额度一个人就吃光。
 *
 *   改成启动时报一次之后：
 *     · 每人每天只碰 1 次数据库（≈32 点），比定时方案再省 2/3
 *     · **数据一点都不丢**：上报的是「当日累计」而不是增量，云端按 (user_id, day)
 *       主键覆盖写。用户听三小时全程不报，下次打开应用时 `pushNow(true)`
 *       会把当天总数整份补上去。本地 localStorage 才是真身，云端只是镜像。
 *     · 代价：后台看板的「今日时长」会滞后到「用户下次打开应用」。
 *       对「当天累计」这种指标没有实际损失，只是看不到「此刻正在听」。
 *
 * 顺带一起删掉的还有 `visibilitychange` 补报（切后台就写一次库）——
 * 它同样是一次全新唤醒，而收益只是让数字早几分钟到云端，不值得。
 *
 * 仍然保留的手动路径：账号面板的「立即同步时长」走 `pushNow(true)`，
 * 需要立刻把数据推上去时随时可用；「回填历史」同理。
 */

/**
 * 开发期自动上报开关。
 *
 * **为什么需要这个开关**（2026-11 实测复盘）：
 *   改 bug 时一天要重启十几次应用，而每次启动都会做两件事 ——
 *   `pushNow(true)`（强制上报，绕过节流）和 `pushProfile` 的 2 秒防抖写。
 *   云开发按 CU（CPU 时间）计费后，一次实例冷启动约 480 核秒 ≈ **45 点**。
 *   于是「改一个 UI bug → 重启看一眼」重复 10 次，就是 450 点 ——
 *   比挂机听一整天歌还贵，而这段时间你根本没在测云同步。
 *
 * 默认行为：开发期（vite dev / dev:desktop）**关闭**，打包版恒为开启。
 * 需要验证云同步时，在渲染进程控制台执行一行即可临时打开：
 *     localStorage.setItem('guaq.cloud.auto', '1')
 *     localStorage.removeItem('guaq.cloud.auto')   // 验完关回去
 *
 * 注意两点：
 *   ① 只关「自动」，「立即同步时长」「备份收藏」这些手动按钮照常可用；
 *   ② 判断 dev 的写法必须让 **字面上出现 `import.meta.env.DEV`**（不加 `?.`）：
 *      Vite 的 define 是文本替换，`import.meta.env?.DEV` 匹配不到，会退化成
 *      运行期变量，生产包里这段就 tree-shake 不掉。本项目没引 vite/client 类型，
 *      所以用类型断言包一层（与 engine.ts 的 IS_DEV 完全一致）。
 */
const AUTO_PUSH = (() => {
  // 同 engine.ts 的 IS_DEV：本项目没引 vite/client 类型，用断言把 import.meta.env 取出来。
  // 关键在于 **字面上仍写着 `import.meta.env.DEV`**，Vite 的 define 才能命中并替换成常量。
  const isDev = (import.meta as unknown as { env: { DEV: boolean } }).env.DEV
  if (!isDev) return true
  try {
    return localStorage.getItem('guaq.cloud.auto') === '1'
  } catch {
    return false
  }
})()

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
      // 同一时刻只允许一个上报在飞（手动按钮与启动上报可能撞在一起）
      if (busy.current) return

      const row = getTodayRow()
      const sig = `${row.day}|${row.seconds}|${row.plays}|${row.songs}`
      if (!force && sig === lastSig.current) return

      busy.current = true
      try {
        const res = await bridge.pushDaily(row)
        if (res.ok) {
          lastSig.current = sig
          setState({ lastPushAt: Date.now(), lastError: null })
        } else {
          // 失败不改签名：下次手动上报会重试同一个值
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
    // 开发期默认不自动上报（见 AUTO_PUSH）：改 bug 反复重启会把额度烧在冷启动上。
    // 手动「立即同步时长」走 pushNow，不受这里影响。
    if (!AUTO_PUSH) return
    // 全部自动上报就这一个点：启动时把「当天累计」整份写一次。
    // 没有定时器、没有切后台补报 —— 见文件头「上报策略」注释，理由是不丢数据但能省掉唤醒。
    void pushNow(true)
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
    if (!AUTO_PUSH) return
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
    if (!AUTO_PUSH) return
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
