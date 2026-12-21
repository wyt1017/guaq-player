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
import { getAllDailyRows, getTodayRow, mergeCloudDaily } from '../lib/playStats'
import { FIRST_SYNC_DAYS, shouldAutoSync, syncWindowDays } from '../lib/cloudSyncThrottle'
import { currentScope, scopedKey } from '../lib/accountScope'

/**
 * 上报策略：**启动时按 7 天窗口批量上报，没有定时器**（2026-11 三次调整）。
 *
 * 成本模型（实测，见 docs/版本号.md 1.13.0 条目）：
 *   云开发按 CU 计费后，成本几乎全是「实例冷启动」—— 每次唤醒约 340 核秒 ≈ **32 点**，
 *   跟这一次传了几行数据完全无关（库里只有 17 行照样这个价）。
 *   所以「多久碰一次」就是全部，请求里的数据量基本免费。
 *
 * 现行节奏：
 *   · **首次**（本地没有上次上报记录，含新注册、换设备）→ 立即上报，带 180 天历史。
 *     这一条不能省：否则新用户注册完要等一周才会出现在后台。
 *   · **之后** → 距上次成功上报不足 7 天就**什么都不做**（0 点、0 请求）；
 *     满 7 天才上报一次，并且把这几天的行**一次 POST 批量带上**。窗口按实际间隔
 *     动态计算（`ceil(间隔天数) + 1`，上限 180 天，见 syncWindowDays）：正常 7 天
 *     间隔就是 8 个活跃天；连续离线/同步失败更久时自动扩窗，不会漏掉较早的活跃天。
 *     窗口按「最后 N 个有播放记录的日子」截取，没打开应用的空档日本来就没有行，不占名额。
 *
 *   按 5 个用户、每人每月 4~5 次上报算 ≈ 690 点/月，占免费额度 23%。
 *
 * 为什么不丢数据：上报的是「当日累计」而不是增量，云端按 (user_id, day) 主键覆盖写。
 * 本地 localStorage 才是真身，云端只是镜像；哪怕用户半个月不开机，一开机就整段补上。
 *
 * 代价只有一个：后台看到的数字最多滞后 7 天。对「谁在用、用了多久」没有实质损失。
 *
 * 明确不做的事（都试过或算过账）：
 *   · 定时器（5 分钟/1 小时）—— 每次触发都是一次全新唤醒，5 分钟方案听 2 小时就是 768 点；
 *   · 切后台补报（原 visibilitychange）—— 最小化一次就 32 点，收益只是早几分钟；
 *   · 每首歌结束 / 暂停补报 —— 事件数与听歌行为成正比，一天几十次，比定时还贵；
 *   · 失败退避重试 —— 断网时重试必然再失败，白烧 32 点，而累计覆盖写下次启动自会补齐。
 *
 * 仍然保留的手动路径：账号面板的「立即同步时长」走 `pushNow(true)`，
 * 需要立刻把数据推上去时随时可用；「回填历史」走 `backfillNow()`。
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

/**
 * 登录后恢复听歌统计的开关（**独立于 AUTO_PUSH**）。
 *
 * 为什么必须解耦：恢复只是一次 pull（只读），开发期若跟着 AUTO_PUSH 一起关掉，
 * 本地调试时恢复链路永远不执行、无法验证。因此开发期默认**开启**；
 * 若改 bug 期间想省掉这次云实例唤醒，可在渲染进程控制台执行：
 *     localStorage.setItem('guaq.cloud.restore', '0')
 *     localStorage.removeItem('guaq.cloud.restore')   // 验完恢复
 * 打包版恒为开启（每次登录态启动都拉，见恢复 effect）。
 */
const AUTO_RESTORE = (() => {
  // 同 AUTO_PUSH：字面上必须保留 `import.meta.env.DEV`，Vite define 才能替换成常量。
  const isDev = (import.meta as unknown as { env: { DEV: boolean } }).env.DEV
  if (!isDev) return true
  try {
    return localStorage.getItem('guaq.cloud.restore') !== '0'
  } catch {
    return true
  }
})()

/**
 * 上次成功上报的时间戳（按账号分仓）。一个键干两件事：
 * ① 判断要不要跳过本次上报；② 决定批量要带几天。
 * 分仓是必须的 —— 否则切账号会把上个账号的节流窗口带过来。
 */
const LAST_SYNC_KEY = 'guaq.cloud.lastSync'

function readLastSync(): number {
  try {
    const n = Number(localStorage.getItem(scopedKey(LAST_SYNC_KEY)))
    return Number.isFinite(n) && n > 0 ? n : 0
  } catch {
    // 隐私模式读不到就当首次：宁可多报一次，也不能永远不报
    return 0
  }
}

function writeLastSync(at: number): void {
  try {
    localStorage.setItem(scopedKey(LAST_SYNC_KEY), String(at))
  } catch {
    /* 写不进去只影响下次节流判断，不影响数据正确性 */
  }
}

/**
 * 已上报水位线（按账号分仓）。**只用于日志与诊断，不参与任何节流/窗口判断**。
 * 记录最近一次成功上报实际覆盖到的活跃天范围，便于排查「某天有没有报上去」。
 */
const WATERMARK_KEY = 'guaq.cloud.watermark'

export interface SyncWatermark {
  /** 记录时间（毫秒） */
  at: number
  /** 触发路径：自动/手动批量同步、手动今日上报、手动历史回填 */
  via: 'sync' | 'push' | 'backfill'
  /** 本次请求的窗口大小（天数） */
  windowDays: number
  /** 本次实际覆盖的活跃天数 */
  days: number
  /** 覆盖到的最早日期（YYYY-MM-DD）；无日数据且无历史范围时为 null */
  fromDay: string | null
  /** 覆盖到的最新日期（YYYY-MM-DD）；无日数据且无历史范围时为 null */
  toDay: string | null
  /**
   * 本次成功上报没有携带任何日数据（刚注册还没听歌）。
   * 此时 days=0，fromDay/toDay 保留上次非空范围，不拿空范围覆盖诊断信息。
   */
  empty?: boolean
}

/** 读取本地已上报水位线（诊断用；不存在/脏值返回 null） */
export function readSyncWatermark(): SyncWatermark | null {
  try {
    const raw = localStorage.getItem(scopedKey(WATERMARK_KEY))
    if (!raw) return null
    const wm = JSON.parse(raw) as Partial<SyncWatermark>
    if (!wm || typeof wm !== 'object') return null
    if (wm.via !== 'sync' && wm.via !== 'push' && wm.via !== 'backfill') return null
    return {
      at: Number.isFinite(wm.at) ? Number(wm.at) : 0,
      via: wm.via,
      windowDays: Number.isFinite(wm.windowDays) ? Number(wm.windowDays) : 0,
      days: Number.isFinite(wm.days) ? Number(wm.days) : 0,
      fromDay: typeof wm.fromDay === 'string' ? wm.fromDay : null,
      toDay: typeof wm.toDay === 'string' ? wm.toDay : null,
      ...(wm.empty === true ? { empty: true } : {}),
    }
  } catch {
    return null
  }
}

function writeWatermark(wm: SyncWatermark): void {
  try {
    localStorage.setItem(scopedKey(WATERMARK_KEY), JSON.stringify(wm))
  } catch {
    /* 仅诊断用，写不进去不影响上报结果 */
  }
}

function fmtWatermark(wm: SyncWatermark): string {
  if (wm.days > 0) {
    return `${wm.via} window=${wm.windowDays} days=${wm.days} range=${wm.fromDay}..${wm.toDay}`
  }
  const kept = wm.fromDay && wm.toDay ? `（保留上次范围 ${wm.fromDay}..${wm.toDay}）` : ''
  return `${wm.via} window=${wm.windowDays} days=0 无日数据${kept}`
}

export interface CloudSyncState {
  /** 最近一次成功上报的时间戳 */
  lastPushAt: number | null
  /** 最近一次失败的中文原因（成功后清空） */
  lastError: string | null
}

/**
 * 一次上报的结果。界面据此决定「提示成功」还是「把失败原因摆出来」——
 * 不能只靠 state.lastError，那是异步状态，按钮回调里读不到本次的结果。
 */
export interface SyncOutcome {
  ok: boolean
  /** 失败原因（中文，可直接展示） */
  error?: string
  /** 本次被跳过（无变化 / 未到节流窗口）：算成功，不该报错 */
  skipped?: boolean
  /** 本次实际写入的日记录天数（批量上报才有意义） */
  days?: number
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
  // 登录后恢复听歌统计：本次运行只跑一次（收藏数变化会重跑自动同步 effect，不能连带重复拉取）
  const restored = useRef(false)
  const restorePromise = useRef<Promise<void>>(Promise.resolve())
  // 恢复代次：登出/重新开始恢复时自增，作废在途 pull 的合并（避免写错账号仓）
  const restoreGen = useRef(0)

  /**
   * 手动立即同步：按上次成功上报的窗口把本地活跃天批量推上去，再写 lastSync。
   *
   * 为什么不能只推「今天」然后重置 lastSync：假设 D1–D4 还没上报，D5 手动推了
   * 今天并把 lastSync 置为 D5，下次自动同步（窗口从 D5 起算）就永远漏掉 D1–D4。
   * 因此这里复用 getAllDailyRows + backfill 的窗口逻辑：先把自上次同步以来窗口内
   * 全部活跃天一次上传（通常 1 个 POST），成功后才推进 lastSync。
   *
   * 返回值是给界面用的：按钮要能区分「真的写进去了」和「失败/被跳过」——
   * 以前它返回 void，账号面板无论成败都显示「已立即同步今日时长」，
   * 用户在断网时看到的是一条假成功。所有 early return 都必须带上明确原因。
   */
  const pushNow = useCallback(
    async (force = false): Promise<SyncOutcome> => {
      if (!loggedIn) return { ok: false, error: '请先登录' }
      const bridge = cloudBridge()
      if (!bridge) return { ok: false, error: '当前环境不支持云端操作' }
      // 同一时刻只允许一个上报在飞（手动按钮与启动上报可能撞在一起）
      if (busy.current) return { ok: false, error: '正在同步中，请稍候' }

      busy.current = true
      try {
        // 恢复（pull + 合并）在途时先等它完成：否则这里会按恢复前的本地较小值
        // 上报并覆盖云端同日的大值（云端是 upsert 覆盖写）。
        await restorePromise.current
        const last = readLastSync()
        const now = Date.now()
        const windowDays = syncWindowDays(last, now)
        let rows = getAllDailyRows(windowDays)
        // 还没有任何活跃天时仍按旧语义上报今天这一行（全零也算一次成功同步）
        if (rows.length === 0) rows = [getTodayRow()]
        const sig = rows.map((r) => `${r.day}|${r.seconds}|${r.plays}|${r.songs}`).join(';')
        // 没变化就是已经在云端了：这算成功，不算失败
        if (!force && sig === lastSig.current) return { ok: true, skipped: true }

        // 多天走批量接口（一次 POST，最多 50 行/批）；单天沿用 pushDaily 减少一层转发
        const res =
          rows.length === 1 ? await bridge.pushDaily(rows[0]) : await bridge.backfill(rows)
        if (res.ok) {
          lastSig.current = sig
          const at = Date.now()
          // 手动同步成功才推进 lastSync：窗口内所有行都已在本次请求里上报
          writeLastSync(at)
          const wm: SyncWatermark = {
            at,
            via: 'push',
            windowDays,
            days: rows.length,
            fromDay: rows[0]?.day ?? null,
            toDay: rows[rows.length - 1]?.day ?? null,
          }
          writeWatermark(wm)
          console.debug('[dbg] 已上报水位线：', fmtWatermark(wm))
          setState({ lastPushAt: at, lastError: null })
          return { ok: true, days: rows.length }
        }
        // 失败不改签名：下次手动上报会重试同一个值
        const error = res.error ?? '上报失败'
        setState((s) => ({ ...s, lastError: error }))
        return { ok: false, error }
      } catch (e) {
        const error = e instanceof Error ? e.message : '上报失败'
        setState((s) => ({ ...s, lastError: error }))
        return { ok: false, error }
      } finally {
        busy.current = false
      }
    },
    [loggedIn],
  )

  /**
   * 自动上报（启动时的唯一入口）：按 7 天窗口决定发不发，发就**一次批量带上多天**。
   *
   * 为什么走 backfill 而不是 pushDaily：后者一次只带一天。7 天一次意味着每次要补
   * 好几天的行，逐天发就是 8 个请求；而批量接口一个 POST 能带 50 行，一次就够。
   */
  const syncNow = useCallback(
    async (force = false): Promise<SyncOutcome> => {
      if (!loggedIn) return { ok: false, error: '请先登录' }
      const bridge = cloudBridge()
      const backfill = bridge?.backfill
      if (!bridge || !backfill) return { ok: false, error: '当前环境不支持云端操作' }
      if (busy.current) return { ok: false, error: '正在同步中，请稍候' }

      const last = readLastSync()
      const now = Date.now()
      // 首次不节流：新用户注册完那一刻就要能在后台看到，否则要等一周。
      // 被节流跳过算「成功」——数据本来就在云端，界面不该弹错误。
      if (!force && !shouldAutoSync(last, now)) return { ok: true, skipped: true }

      busy.current = true
      try {
        // 同 pushNow：先等登录恢复合并完成，再计算要上报的行
        await restorePromise.current
        // ① 日数据：首次补 180 天历史，之后按实际间隔扩窗（上限 180 天），一次 POST 带上
        const windowDays = syncWindowDays(last, now)
        const rows = getAllDailyRows(windowDays)
        if (rows.length) {
          const res = await backfill(rows)
          if (!res.ok) {
            const error = res.error ?? '上报失败'
            setState((s) => ({ ...s, lastError: error }))
            return { ok: false, error }
          }
        }
        // ② 资料行：另一张表。PostgREST 一个端点只能写一张表，只能独立请求 ——
        //    但它落在同一个已唤醒的实例里，是热请求（约 1 点），可以忽略。
        //    这一路失败**只记录、不提示**：日数据已经写进去了，资料行下次会跟着补；
        //    返回 {ok:false} 与抛错同样按失败处理，都不能否定已成功的日数据同步，
        //    更不能阻止写 lastSync（否则下次启动会重发整段日数据）。
        try {
          const profileRes = await bridge.pushProfile({ favoritesCount, playlistsCount })
          if (!profileRes?.ok) {
            console.warn('[dbg] 资料行上报失败：', profileRes?.error ?? '未知错误')
          }
        } catch (e) {
          console.warn('[dbg] 资料行上报异常：', e instanceof Error ? e.message : String(e))
        }

        // 窗口时间点无条件写入：即使这次一行日数据都没有（刚注册还没听歌）也要写，
        // 否则下次启动又被当成「首次」，退化成每次开机都发一轮。
        const at = Date.now()
        writeLastSync(at)
        // 无日数据时不要用空范围覆盖上次非空范围：保留上次 fromDay/toDay 并标记 empty，
        // 便于诊断时仍能看到最近一次实际覆盖到的日期。
        const prevWm = rows.length === 0 ? readSyncWatermark() : null
        const wm: SyncWatermark = {
          at,
          via: 'sync',
          windowDays,
          days: rows.length,
          fromDay: rows[0]?.day ?? prevWm?.fromDay ?? null,
          toDay: rows[rows.length - 1]?.day ?? prevWm?.toDay ?? null,
          ...(rows.length === 0 ? { empty: true } : {}),
        }
        writeWatermark(wm)
        lastSig.current = ''
        setState({ lastPushAt: at, lastError: null })
        console.debug('[dbg] 云端上报完成：', rows.length, '天；水位线', fmtWatermark(wm))
        return { ok: true, days: rows.length }
      } catch (e) {
        const error = e instanceof Error ? e.message : '上报失败'
        setState((s) => ({ ...s, lastError: error }))
        return { ok: false, error }
      } finally {
        busy.current = false
      }
    },
    [loggedIn, favoritesCount, playlistsCount],
  )

  /**
   * 登录后从云端恢复听歌统计（日级合并，规则见 mergeCloudDaily）。
   *
   * 幂等：按天取并集、重叠天各指标取最大，重复执行结果一致；只增不减，
   * 不会把本地未上报的数据清零，也不会让云端旧值覆盖本地更大的值。
   * 失败只记日志，不弹错误（离线登录不该被恢复失败打扰）。
   */
  const restoreStats = useCallback(async (): Promise<void> => {
    const bridge = cloudBridge()
    const pull = bridge?.pull
    if (!bridge || !pull) return
    const gen = restoreGen.current
    const scopeAtStart = currentScope()
    try {
      const res = await pull()
      if (!res.ok) {
        console.warn('[dbg] 云端听歌统计恢复失败：', res.error ?? '未知错误')
        return
      }
      // 在途期间若已登出/切账号（或新一轮恢复开始），放弃合并，避免写错账号仓
      if (gen !== restoreGen.current || currentScope() !== scopeAtStart) {
        console.debug('[dbg] 云端听歌统计恢复已放弃：登录态/账号作用域已变化')
        return
      }
      const daily = res.data?.daily
      if (!Array.isArray(daily) || daily.length === 0) return
      const merged = mergeCloudDaily(daily)
      if (merged.changed) {
        console.debug(
          '[dbg] 云端听歌统计已合并：新增',
          merged.addedDays,
          '天，更新',
          merged.updatedDays,
          '天',
        )
      }
    } catch (e) {
      console.warn('[dbg] 云端听歌统计恢复异常：', e instanceof Error ? e.message : String(e))
    }
  }, [])

  // ① 恢复先于自动同步：先把云端日数据合并到本地（取最大值），再让首次同步把
  //    合并后的结果推上去。否则首次同步可能先拿本地较小的值覆盖云端，恢复再拉
  //    回来时云端的大值已经丢了。
  useEffect(() => {
    if (!loggedIn) {
      // 作废在途恢复：未来即使出现「不 reload 的登出/切号」，也不会把云端数据合并到错误仓
      restoreGen.current++
      restored.current = false
      restorePromise.current = Promise.resolve()
      return
    }
    // 恢复与自动上报解耦：开发期默认也拉取（见 AUTO_RESTORE），便于验证恢复链路
    if (!AUTO_RESTORE || restored.current) return
    restored.current = true
    restoreGen.current++
    restorePromise.current = restoreStats()
  }, [loggedIn, restoreStats])

  useEffect(() => {
    if (!loggedIn) {
      lastSig.current = ''
      return
    }
    // 开发期默认不自动上报（见 AUTO_PUSH）：改 bug 反复重启会把额度烧在冷启动上。
    // 手动「立即同步时长」走 pushNow，不受这里影响。
    if (!AUTO_PUSH) return
    // 自动上报唯一入口：首次立即发，之后满 7 天才发（见文件头「上报策略」）。
    // 用 setTimeout 延后一个宏任务：上报是网络副作用，没必要卡在首帧提交里；
    // 也避开「在 effect 里同步 setState」（上报成功会更新 lastPushAt 触发级联渲染）。
    // 必须等本次登录的恢复跑完再同步（见上一条 effect），避免两边互相覆盖。
    let cancelled = false
    const timer = setTimeout(() => {
      void restorePromise.current.then(() => {
        if (!cancelled) void syncNow()
      })
    }, 0)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [loggedIn, syncNow])

  /**
   * 历史回填：把本地已有的每一天批量推到云端。
   *
   * 为什么还需要手动入口：日常上报只补窗口内的几天，而「登录之前」的历史
   * （旧版本、未登录期间、换设备）永远轮不到它。用户用了三个月再登录，
   * 后台的「近 30 天」其实只有登录之后那几天 —— 只能手动补一次。
   *
   * 幂等：按 (user_id, day) 覆盖写，重复执行只会写入同样的值。
   */
  const backfillNow = useCallback(async () => {
    const bridge = cloudBridge()
    if (!bridge?.backfill) return { ok: false as const, error: '当前环境不支持云端操作' }
    // 等恢复合并完成再取本地行，避免恢复在途时用较小值覆盖云端历史
    await restorePromise.current
    const rows = getAllDailyRows(FIRST_SYNC_DAYS)
    if (!rows.length) return { ok: true as const, uploaded: 0 }
    const res = await bridge.backfill(rows)
    if (!res.ok) return { ok: false as const, error: res.error ?? '回填失败' }
    // 回填也算一次成功上报：窗口从此刻重新计时，避免紧接着又自动发一轮
    const at = Date.now()
    writeLastSync(at)
    const wm: SyncWatermark = {
      at,
      via: 'backfill',
      windowDays: FIRST_SYNC_DAYS,
      days: rows.length,
      fromDay: rows[0]?.day ?? null,
      toDay: rows[rows.length - 1]?.day ?? null,
    }
    writeWatermark(wm)
    console.debug('[dbg] 历史回填完成：', rows.length, '天；水位线', fmtWatermark(wm))
    lastSig.current = ''
    setState((s) => ({ ...s, lastPushAt: at, lastError: null }))
    return { ok: true as const, uploaded: res.data?.uploaded ?? rows.length }
  }, [])

  return { ...state, pushNow, backfillNow, syncNow }
}
