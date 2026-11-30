// 版本更新提示：启动后查一次静态站点上的 version.json，有新版本就露出横幅。
//
// 三个刻意的选择：
//  1. **一次运行只请求一次**。用模块级 inflight 共享同一个 Promise —— 渲染层是
//     StrictMode，effect 会执行两遍，若按「看到在飞就 return」的写法，第二次会空转、
//     第一次的结果又被卸载守卫丢掉，结果就是永远不提示（云同步那边踩过同一个坑）。
//  2. **失败即静默**。主进程已经把所有异常吃掉了，这里再兜一层 catch，
//     任何情况下都不弹错误、不影响启动。
//  3. **「稍后」按版本记忆**。关掉的只是这一个版本，下次发新版还会提示；
//     force 为 true 时连关闭按钮都不渲染。
import { useCallback, useEffect, useState } from 'react'

/** 启动后延迟多久再查：避开首帧渲染与音频初始化，3 秒后网络与播放链路都已空闲 */
const CHECK_DELAY_MS = 3000

/** 已忽略的版本号（localStorage）。按版本存，不用布尔值 —— 否则新版也一起被吞掉 */
const DISMISS_KEY = 'guaq.update.dismissed'

/** 模块级去重：一次页面生命周期内只发一次请求 */
let inflight: Promise<GuaqUpdateCheck | null> | null = null

function checkOnce(): Promise<GuaqUpdateCheck | null> {
  const bridge = window.guaq?.update
  if (!bridge) return Promise.resolve(null)
  if (!inflight) inflight = bridge.check().catch(() => null)
  return inflight
}

function readDismissed(): string {
  try {
    return localStorage.getItem(DISMISS_KEY) ?? ''
  } catch {
    return ''
  }
}

export interface UpdateState {
  /** 有新版时非 null；null 表示「没有更新」或「没查到」，两者对外不区分 */
  check: GuaqUpdateCheck | null
  /** 是否应该显示横幅 */
  visible: boolean
  /** 忽略这个版本（force 时不可用） */
  dismiss: () => void
  /** 打开下载页；主地址失败会自动试备用地址 */
  download: () => Promise<{ ok: boolean; error?: string }>
}

export function useUpdate(): UpdateState {
  const [check, setCheck] = useState<GuaqUpdateCheck | null>(null)
  const [dismissed, setDismissed] = useState<string>(readDismissed)

  useEffect(() => {
    let alive = true
    const timer = setTimeout(() => {
      void checkOnce().then((res) => {
        if (alive && res) setCheck(res)
      })
    }, CHECK_DELAY_MS)
    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [])

  const dismiss = useCallback(() => {
    if (!check) return
    try {
      localStorage.setItem(DISMISS_KEY, check.latest.version)
    } catch {
      /* 隐私模式写不进去：本次运行内仍然生效（下面的 state 兜住了） */
    }
    setDismissed(check.latest.version)
  }, [check])

  const download = useCallback(async () => {
    if (!check) return { ok: false, error: '没有可用的下载地址' }
    const bridge = window.guaq?.update
    if (!bridge) return { ok: false, error: '当前环境不支持' }
    const first = await bridge.open(check.latest.url)
    if (first.ok || !check.latest.mirror) return first
    // 主地址打不开（GitHub 在国内偶发超时）时再试备用源
    return bridge.open(check.latest.mirror)
  }, [check])

  const visible = Boolean(check && (check.latest.force || check.latest.version !== dismissed))

  return { check, visible, dismiss, download }
}
