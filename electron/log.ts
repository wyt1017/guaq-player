// 主进程调试日志：DBG 集中开关，避免长期留脏输出。
const DBG = true

export function dlog(...args: unknown[]): void {
  if (DBG) console.log('[dbg]', ...args)
}
