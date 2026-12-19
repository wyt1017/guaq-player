import { useLayoutEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'

/**
 * 判断一个「内部滚动容器」当前是否真的能滚动（内容高度 > 可视高度）。
 *
 * 原型里列表区滚动时底部要加渐隐遮罩（`.is-scroll`），但整页本身不滚动。
 * 内容不变时只看一次，异步数据/筛选变化时由调用方传入 depsKey 触发重算；
 * 同时用 ResizeObserver + MutationObserver 兜住窗口缩放与子节点增删。
 *
 * 返回 ref 与 isScroll 状态：`<div ref={ref} className={isScroll ? 'is-scroll' : ''}>`
 * 已经自带 ref 的列表（搜索虚拟滚动）可传 externalRef 复用同一 DOM 节点。
 */
export function useScrollMask<T extends HTMLElement>(depsKey = '', externalRef?: RefObject<T>) {
  const ownRef = useRef<T>(null)
  const ref = externalRef ?? ownRef
  const [isScroll, setIsScroll] = useState(false)

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const update = () => {
      const next = el.scrollHeight > el.clientHeight + 2
      setIsScroll((prev) => (prev === next ? prev : next))
    }
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    const mo = new MutationObserver(update)
    mo.observe(el, { childList: true, subtree: true, characterData: true })
    return () => {
      ro.disconnect()
      mo.disconnect()
    }
  }, [depsKey, ref])

  return { ref, isScroll }
}
