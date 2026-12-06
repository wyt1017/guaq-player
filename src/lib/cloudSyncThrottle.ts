// 云端自动上报的节流判定（纯函数，零 IO / 零 DOM）。
//
// 为什么单独抽出来：这段逻辑决定「一个月花 690 点还是 4800 点」，
// 而它错了**不会报错**，只会默默多发请求 —— 属于「沉默的成本回归」。
// 所以把阈值收成常量、判定收成纯函数，由 scripts/sync-throttle-verify.mjs 断言。
// （同 electron/version.ts、electron/miniGeometry.ts 的做法。）
//
// 成本背景：云开发按 CU 计费后，一次数据库唤醒 ≈ 32 点，与这次传几行数据无关。
// 因此唯一的杠杆是「多久碰一次」，而不是「传多少」。

export const DAY_MS = 86_400_000

/** 距上次成功上报不足这么多天就跳过：0 请求、0 点 */
export const SYNC_INTERVAL_DAYS = 7

/** 每次批量上报往回带的天数：窗口 + 1，正好覆盖「上次上报之后」的所有天 */
export const SYNC_WINDOW_DAYS = SYNC_INTERVAL_DAYS + 1

/** 首次上报（新注册 / 换设备 / 换账号）要补多久历史 */
export const FIRST_SYNC_DAYS = 180

/**
 * 本地没有上次上报记录。
 * 容忍脏值（NaN / 负数 / 非数字）都当首次 —— 宁可多报一次，
 * 也不能因为一个坏值让用户的数据永远上不了云。
 */
export function isFirstSync(last: number): boolean {
  return !(Number.isFinite(last) && last > 0)
}

/**
 * 本次启动要不要自动上报。
 *
 * 首次必须报：否则新用户注册后要等满一个窗口才会出现在后台。
 * 之后必须满窗口：`last` 在未来（时钟回拨）时差值可能为负，同样判为「不发」——
 * 这里用 `>=` 而不是 `>`，边界正好落在第 7 天整天。
 */
export function shouldAutoSync(last: number, now: number): boolean {
  if (isFirstSync(last)) return true
  return now - last >= SYNC_INTERVAL_DAYS * DAY_MS
}

/** 本次上报应该往回带多少天的行 */
export function syncWindowDays(last: number): number {
  return isFirstSync(last) ? FIRST_SYNC_DAYS : SYNC_WINDOW_DAYS
}
