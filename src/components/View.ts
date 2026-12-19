/**
 * 视图枚举。
 *
 * `particle` 是「正在播放」的沉浸式子模式，不是一级导航：侧栏高亮与视图切换
 * 都按 `now` 处理。其余 8 个值为一级页面，与原型导航一一对应。
 */
export type View =
  'now' | 'daily' | 'search' | 'rank' | 'queue' | 'likes' | 'stats' | 'settings' | 'particle'
