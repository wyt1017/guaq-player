import { useEffect } from 'react'
import { extractPalette } from '../lib/colorEngine'
import { coverUrl } from '../lib/mediaUrl'

/**
 * 封面取色（重构 P3 步骤 4 从 App 迁出，纯搬移）：随当前歌曲封面变化，
 * 取其主色写入根节点 CSS 变量（--guaq-primary/secondary/accent/base），
 * 驱动整页光影。取色为异步，用 alive 标记避免切歌竞态写回过期结果。
 *
 * 另写入两个对比度安全的前景色令牌：亮封面（如纯白/亮黄）会把 primary 提到
 * 很亮的区间，此时白字只有 1.3~2.2:1，必须由 onPrimary/onAccent 换成深色字。
 */
export function useCoverPalette(cover: string | undefined) {
  useEffect(() => {
    let alive = true
    void extractPalette(coverUrl(cover)).then((p) => {
      if (!alive) return
      const s = document.documentElement.style
      s.setProperty('--guaq-primary', p.primary)
      s.setProperty('--guaq-secondary', p.secondary)
      s.setProperty('--guaq-accent', p.accent)
      s.setProperty('--guaq-base', p.base)
      s.setProperty('--guaq-on-primary', p.onPrimary)
      // 按钮渐变走等亮度端点，保证单一前景色对两端都达标
      s.setProperty('--guaq-grad-from', p.gradFrom)
      s.setProperty('--guaq-grad-to', p.gradTo)
      s.setProperty('--guaq-on-accent', p.onAccent)
    })
    return () => {
      alive = false
    }
  }, [cover])
}
