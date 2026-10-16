// 歌词纯函数层（从 NowPlaying 抽出）。
//
// 为什么单开一个文件：`activeLyricIndex` 原先只是 NowPlaying 组件内的局部函数，
// 抽成纯函数后可独立编译跑断言，也避免「当前行」判定散落在组件里。
// 本文件零 React / 零 DOM：输入相同必然输出相同，可直接编译跑断言。

/** 歌词当前行：取最后一条 time <= t 的行；-1 表示尚未开始 */
export function activeLyricIndex(times: readonly number[], t: number): number {
  let idx = -1
  for (let i = 0; i < times.length; i++) {
    if (times[i] <= t) idx = i
    else break
  }
  return idx
}
