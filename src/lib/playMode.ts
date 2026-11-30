// 播放模式的**唯一真源**：切换顺序 + 界面文案。
//
// 为什么必须收敛到一处：模式文案原先在 NowPlaying 与 ParticleSpace 各写了一份
// （两处 Record<PlayMode,string>），加「列表循环」档后两份必然漂移 —— 表现是
// 一个界面写「列表循环」、另一个还写「顺序播放」，而引擎已经在回卷，用户看哪句都错。
// 现在引擎的 cycleMode 与所有界面都从本文件取值。
import type { PlayMode } from '../hooks/player/types'

/**
 * 循环切换顺序（与网易云 PC 一致）：
 * 顺序播放 → 列表循环 → 随机播放 → 单曲循环 → 回到顺序播放。
 */
export const PLAY_MODE_CYCLE: PlayMode[] = ['order', 'repeat', 'shuffle', 'loop']

/** 模式显示文案。顺序播放与列表循环是两件事，不能混用同一个词。 */
export const PLAY_MODE_LABEL: Record<PlayMode, string> = {
  order: '顺序播放',
  repeat: '列表循环',
  shuffle: '随机播放',
  loop: '单曲循环',
}
