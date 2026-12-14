import { useEffect, useRef } from 'react'
import { usePlayer, usePosition } from '../hooks/usePlayer'
import { useLyricPrefs, useLyricOffset } from '../hooks/useLyricPrefs'
import { keyOf } from '../hooks/player/types'

/**
 * 桌面歌词桥（重构 P3 步骤 7 从 App 迁出，纯搬移）：
 * 单独订阅 250ms 高频进度，算出「上一/当前/下一」句，只在当前句文本变化时
 * 经 IPC 推给主进程浮窗。独立成组件后，高频进度刷新被隔离在桥内，
 * App 主体与其余页面不再跟随重渲染。无 UI 输出。
 */
export default function DesktopLyricBridge() {
  const position = usePosition()
  const { currentSong, playing, lyrics } = usePlayer()
  // 仅为触发「首次挂载把偏好同步给主进程浮窗」（useLyricPrefs 内幂等）。
  // 本组件永远挂载在 App 外层，而 NowPlaying 只在 view==='now' 时渲染——
  // 同步点放这里才不会因为用户停在设置页而漏掉。
  useLyricPrefs()
  // 校准偏移按歌曲取：本曲没单独校准过才回退全局值。
  const offset = useLyricOffset(currentSong ? keyOf(currentSong) : '')
  const lyricSent = useRef('')

  useEffect(() => {
    if (!window.guaq?.isDesktop) return
    // 只在「当前句文本 + 播放态」真正变化时发送，避免节流循环刷 IPC。
    // 去重键必须纳入 playing：暂停/继续时当前句文本没变，若只比 cur，浮窗会收不到
    // playing 翻转，进度动画（暂停定格 / 继续滚动）就永远不更新。
    let cur: string
    if (currentSong && lyrics.length > 0) {
      const adjusted = position + offset
      let idx = -1
      for (let i = 0; i < lyrics.length; i++) {
        if (lyrics[i].time <= adjusted) idx = i
        else break
      }
      cur = idx >= 0 ? lyrics[idx].text : ''
      const key = `${playing ? '1' : '0'}|${cur}`
      if (key !== lyricSent.current) {
        lyricSent.current = key
        window.guaq!.lyricSet({
          prev: idx > 0 ? lyrics[idx - 1].text : '',
          line: cur,
          next: idx >= 0 && idx < lyrics.length - 1 ? lyrics[idx + 1].text : '',
          playing,
        })
      }
    } else if (currentSong) {
      // 有歌在放但暂时没有歌词，清空浮窗当前句（同样纳入播放态去重）
      const key = `${playing ? '1' : '0'}|`
      if (key !== lyricSent.current) {
        lyricSent.current = key
        window.guaq!.lyricSet({ line: '', prev: '', next: '', playing })
      }
    } else {
      // 无歌：复位浮窗为占位提示
      const key = '0|'
      if (key !== lyricSent.current) {
        lyricSent.current = key
        window.guaq!.lyricSet({ line: '', prev: '', next: '', playing: false })
      }
    }
  }, [lyrics, position, currentSong, playing, offset])

  return null
}
