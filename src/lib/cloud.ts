// 渲染层的云能力入口：统一在一个地方判断「用哪条云桥」。
//
// 为什么不让组件直接写 window.guaq?.cloud?.xxx：Web 预览（vite dev）没有
// preload，window.guaq 整个是 undefined。分散判断二十处，迟早有一处写成
// window.guaq.cloud.xxx 然后在浏览器里崩成白屏。这里收成一处，组件只面对
// 一个桥对象。
//
// 两条实现：
//  桌面端 → window.guaq.cloud（主进程发请求、令牌不出进程）
//  网页端 → webCloudBridge（浏览器直连云端，见 lib/cloudWeb.ts）
// 桌面端始终优先：即使某天 Web 形态被嵌进 Electron，也不会退化成弱安全模型。
import { webCloudBridge } from './cloudWeb'

export type CloudBridge = NonNullable<Window['guaq']>['cloud']

/** 取云桥；纯 SSR（无 window）时返回 undefined，浏览器里总有可用的实现 */
export function cloudBridge(): CloudBridge | undefined {
  if (typeof window === 'undefined') return undefined
  return window.guaq?.cloud ?? webCloudBridge
}

/** 当前环境是否有云能力（决定账号入口显不显示） */
export function cloudAvailable(): boolean {
  return Boolean(cloudBridge())
}

export interface AccountSnapshot {
  loggedIn: boolean
  uid?: string
  username?: string
  expiresAt?: number
}

/** 「已登录」的统一判定：登录态 + 有 uid */
export function isSignedIn(snap: AccountSnapshot | null | undefined): boolean {
  return Boolean(snap?.loggedIn && snap.uid)
}
