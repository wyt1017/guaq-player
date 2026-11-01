// 渲染层的云能力入口：统一在一个地方判断「有没有主进程」。
//
// 为什么不让组件直接写 window.guaq?.cloud?.xxx：Web 预览（vite dev）没有
// preload，window.guaq 整个是 undefined。分散判断二十处，迟早有一处写成
// window.guaq.cloud.xxx 然后在浏览器里崩成白屏。这里收成一处，组件只面对
// 一个可能为 undefined 的桥对象。

export type CloudBridge = NonNullable<Window['guaq']>['cloud']

/** 取云桥；Web 预览 / 非 Electron 环境返回 undefined */
export function cloudBridge(): CloudBridge | undefined {
  if (typeof window === 'undefined') return undefined
  return window.guaq?.cloud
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
