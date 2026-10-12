/**
 * 无障碍偏好：系统的「减少动态效果」开关。
 *
 * 为什么需要：index.css 里的 `@media (prefers-reduced-motion: reduce)` 只能
 * 中和 CSS 动画/过渡，**管不到 JS 驱动的动效**。本项目最耗动的三处恰好都是 JS：
 *   - usePulse 每秒 15 次写 --guaq-pulse（驱动三张 blur(70px) 巨幅层缩放）
 *   - Spectrum 每帧改 28 个柱高（60fps）
 *   - useLyricScroll 用 behavior:'smooth' 编程式平滑滚动
 * 这些在减少动效模式下必须由 JS 自己让位。
 */

const QUERY = '(prefers-reduced-motion: reduce)'

/** 当前是否要求减少动态效果 */
export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia(QUERY).matches
}

/**
 * 订阅「减少动态效果」偏好的变化（用户在系统设置里随时可改）。
 * 返回退订函数。环境不支持 matchMedia 时返回空退订函数。
 */
export function onReducedMotionChange(cb: (reduced: boolean) => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {}
  const mql = window.matchMedia(QUERY)
  const handler = (e: MediaQueryListEvent) => cb(e.matches)
  mql.addEventListener('change', handler)
  return () => mql.removeEventListener('change', handler)
}
