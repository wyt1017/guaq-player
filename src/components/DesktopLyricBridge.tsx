import { useEffect, useRef } from 'react'
import { usePlayer, usePosition } from '../hooks/usePlayer'
import { useLyricPrefs } from '../hooks/useLyricPrefs'

/**
 * 桌面歌词桥（重构 P3 步骤 7 从 App 迁出，纯搬移）：
 * 单独订阅 250ms 高频进度，算出「上一/当前/下一」句，只在当前句文本变化时
 * 经 IPC 推给主进程浮窗。独立成组件后，高频进度刷新被隔离在桥内，
 * App 主体与其余页面不再跟随重渲染。无 UI 输出。
 */
export default function DesktopLyricBridge() {
  const position = usePosition()
  const { currentSong, playing, lyrics } = usePlayer()
  const { lyricPrefs } = useLyricPrefs()
  const lyricSent = useRef('')

  useEffect(() => {
    if (!window.guaq?.isDesktop) return
    // 只在当前句文本真正变化时发送，避免节流循环刷 IPC
    let cur: string
    if (currentSong && lyrics.length > 0) {
      const adjusted = position + lyricPrefs.offset
      let idx = -1
      for (let i = 0; i < lyrics.length; i++) {
        if (lyrics[i].time <= adjusted) idx = i
        else break
      }
      cur = idx >= 0 ? lyrics[idx].text : ''
      const payload: GuaqLyricPayload = {
        prev: idx > 0 ? lyrics[idx - 1].text : '',
        line: cur,
        next: idx >= 0 && idx < lyrics.length - 1 ? lyrics[idx + 1].text : '',
        playing,
      }
      if (cur !== lyricSent.current) {
        lyricSent.current = cur
        window.guaq!.lyricSet(payload)
      }
    } else if (currentSong) {
      // 有歌在放但暂时没有歌词，清空浮窗当前句
      if (lyricSent.current !== '') {
        lyricSent.current = ''
        window.guaq!.lyricSet({ line: '', prev: '', next: '', playing })
      }
    } else {
      // 无歌：复位浮窗为占位提示
      if (lyricSent.current !== '') {
        lyricSent.current = ''
        window.guaq!.lyricSet({ line: '', prev: '', next: '', playing: false })
      }
    }
  }, [lyrics, position, currentSong, playing, lyricPrefs.offset])

  return null
}
