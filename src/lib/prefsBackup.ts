// 偏好设置的云端备份 / 恢复。
//
// 为什么不通过各 hook 的 setter 逐项恢复：这五类偏好（外观 / 音质 / 音效 /
// 歌词 / 粒子）分别由五个模块级的 store 管理，各自还带 DOM 副作用
// （写 <html> 的 data 属性、重建音频链）。逐个调用 setter 既啰嗦又容易出现
// 「界面变了但音频链没跟上」的不一致。
//
// 它们有一个共同点：**模块加载时从 localStorage 取初值**。所以只要把值写回去
// 再重载一次，五个 store 会各自走一遍正常的初始化路径，比手工重灌安全得多。
//
// 存的是**原始 JSON 字符串**而不是解析后的对象：各模块读取时本来就有逐字段
// 校验（旧版本结构、手改值都会被退回默认），这里提前解析反而要多维护一套形状。
import { scopedKey } from './accountScope'

/** 参与备份的偏好键。队列/收藏/歌单走 guaq_blobs 的其他字段，不在这里重复 */
const PREF_KEYS = [
  'guaq.appearance',
  'guaq.audioQuality',
  'guaq.fxSettings',
  'guaq.lyricPrefs',
  'guaq.particle',
] as const

export type PrefsBundle = Record<string, string>

/** 收集当前账号的偏好（未设置的项不会出现在结果里，恢复时也就不会覆盖默认值） */
export function collectPrefs(): PrefsBundle {
  const out: PrefsBundle = {}
  for (const key of PREF_KEYS) {
    try {
      const raw = localStorage.getItem(scopedKey(key))
      if (raw !== null && raw !== '') out[key] = raw
    } catch {
      /* 隐私模式下读不到就当没设置 */
    }
  }
  return out
}

/**
 * 写回偏好。返回实际写入的项数。
 *
 * **只补本机还没设置的项**，与收藏/歌单恢复的策略保持一致：本机已有值一律保留。
 * 那些值是用户此刻正在用的设置，用一份历史快照去覆盖它，等于在用户没要求的情况下
 * 改掉他的界面 —— 和「恢复」这个词给人的预期正好相反。
 *
 * 写入后**需要重载页面**才生效：各 store 只在模块初始化时读一次 localStorage。
 * 调用方应据此提示用户，不要谎称「已生效」。
 */
export function applyPrefs(prefs: unknown): number {
  if (!prefs || typeof prefs !== 'object') return 0
  const src = prefs as Record<string, unknown>
  let written = 0
  for (const key of PREF_KEYS) {
    const value = src[key]
    // 只接受字符串：云端 JSON 可能被手改过，非字符串写进去会让 store 读取时崩
    if (typeof value !== 'string' || !value) continue
    try {
      // 本机已有设置 → 保留本机，不覆盖
      if (localStorage.getItem(scopedKey(key)) !== null) continue
      localStorage.setItem(scopedKey(key), value)
      written++
    } catch {
      /* 存储满或被禁：跳过这一项，不影响其他偏好 */
    }
  }
  return written
}
