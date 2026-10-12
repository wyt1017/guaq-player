import { useEffect } from 'react'
import { extractPalette } from '../lib/colorEngine'
import { coverUrl } from '../lib/mediaUrl'

/**
 * 封面取色（重构 P3 步骤 4 从 App 迁出，纯搬移）：随当前歌曲封面变化，
 * 取其主色写入根节点 CSS 变量（--guaq-primary/secondary/accent/base），
 * 驱动整页光影。取色为异步，用 alive 标记避免切歌竞态写回过期结果。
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
    })
    return () => {
      alive = false
    }
  }, [cover])
}
