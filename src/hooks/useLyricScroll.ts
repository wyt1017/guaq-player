import { useEffect, useRef } from 'react'
import type { LyricLine } from './usePlayer'
import { prefersReducedMotion } from '../lib/a11y'

/**
 * 歌词滚动（重构 P3 步骤 3 从 NowPlaying 迁出，纯搬移）：
 * 1) 给 .lyric-lines 加半容器高的上下 padding，让开头/结尾的行也能滚到中线
 *    （否则首行需要的滚动位置为负，被 clamp 到 0 后高亮行贴顶）；
 * 2) 把当前高亮行平滑滚到容器中线（active 行位于第一层子元素 .lyric-lines 内），
 *    smooth 让换行时滚动过渡丝滑，而不是每句瞬移。
 *
 * 返回绑定到 .lyric-scroll 的 ref。
 */
export function useLyricScroll(lyrics: LyricLine[], active: number) {
  const lyricBox = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const box = lyricBox.current
    const lines = box?.firstElementChild as HTMLElement | null
    if (!box || !lines) return
    const applyPad = () => {
      const h = Math.max(0, Math.round(box.clientHeight / 2))
      lines.style.paddingTop = `${h}px`
      lines.style.paddingBottom = `${h}px`
    }
    applyPad()
    window.addEventListener('resize', applyPad)
    return () => window.removeEventListener('resize', applyPad)
  }, [lyrics])

  useEffect(() => {
    const box = lyricBox.current
    if (!box || active < 0) return
    const lines = box.firstElementChild
    const line = lines?.children[active] as HTMLElement | undefined
    if (!line) return
    // 用「行相对滚动容器的纵向偏移」而非 line.offsetTop：offsetTop 相对 offsetParent，
    // 一旦滚动容器的定位上下文变化（祖先有无 position、外层 padding）就会整体偏移，
    // 高亮行会恒定偏离中线。getBoundingClientRect 之差再叠加当前 scrollTop，
    // 得到的就是与滚动量同基准的偏移，不依赖任何祖先定位。
    const lineTop =
      line.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop
    box.scrollTo({
      top: Math.max(0, lineTop - box.clientHeight / 2 + line.clientHeight / 2),
      // 减少动态效果时用 auto 直接跳到位：smooth 是编程式滚动，
      // CSS 的 prefers-reduced-motion 管不到它（逐句平滑滚动对前庭敏感用户不友好）
      behavior: prefersReducedMotion() ? 'auto' : 'smooth',
    })
  }, [active])

  return lyricBox
}
