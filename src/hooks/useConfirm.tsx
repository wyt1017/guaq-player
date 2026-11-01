import { useCallback, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import ConfirmDialog from '../components/ConfirmDialog'
import type { ConfirmOptions } from '../components/ConfirmDialog'

interface Pending extends ConfirmOptions {
  resolve: (value: boolean) => void
}

/**
 * 确认弹窗（Promise 风格）。
 *
 * 用法：
 *   const { confirm, dialog } = useConfirm()
 *   if (!(await confirm({ title, lines }))) return
 *   return <>{dialog}...</>
 *
 * 为什么不用 window.confirm：原生对话框与液态玻璃风格割裂，而且没法把
 * 「会删掉哪几类数据」结构化地摆出来 —— 恰恰是这个说明决定了用户点不点。
 * 注销要连续两次确认，Promise 风格让「第一次没通过就 return」写起来很自然。
 */
export function useConfirm() {
  const [pending, setPending] = useState<Pending | null>(null)
  // resolve 必须放 ref：在 setState 的 updater 里调用它属于副作用，
  // 严格模式下会执行两次（Promise 只能 resolve 一次，第二次静默丢弃，
  // 但上层的 await 可能因此永远挂着）。
  const pendingRef = useRef<Pending | null>(null)

  const confirm = useCallback(
    (opts: ConfirmOptions) =>
      new Promise<boolean>((resolve) => {
        const p: Pending = { ...opts, resolve }
        pendingRef.current = p
        setPending(p)
      }),
    [],
  )

  const settle = useCallback((value: boolean) => {
    const p = pendingRef.current
    pendingRef.current = null
    setPending(null)
    p?.resolve(value)
  }, [])

  const dialog: ReactNode = pending ? <ConfirmDialog opts={pending} onSettle={settle} /> : null

  return { confirm, dialog }
}
