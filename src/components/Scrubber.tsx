import { useCallback, useRef } from 'react'
import type { CSSProperties, KeyboardEvent, PointerEvent } from 'react'

interface ScrubberProps {
  /** 0~1 */
  value: number
  /** 静态展示模板下无需交互，故为可选 */
  onChange?: (v: number) => void
  variant?: 'track' | 'vol'
  /** 竖向滑杆（音量悬浮弹出时使用），仅配合 vol 变体 */
  vertical?: boolean
  label: string
  step?: number
}

/** 进度/音量条。传入 onChange 时可拖拽与键盘微调，否则仅作展示。 */
export default function Scrubber({ value, onChange, variant = 'track', vertical = false, label, step = 0.05 }: ScrubberProps) {
  const rootRef = useRef<HTMLDivElement>(null)
  const dragging = useRef(false)

  const emit = useCallback(
    (clientX: number, clientY: number) => {
      const el = rootRef.current
      if (!el || !onChange) return
      const r = el.getBoundingClientRect()
      if (vertical) {
        if (r.height <= 0) return
        onChange(Math.min(1, Math.max(0, 1 - (clientY - r.top) / r.height)))
      } else {
        if (r.width <= 0) return
        onChange(Math.min(1, Math.max(0, (clientX - r.left) / r.width)))
      }
    },
    [onChange, vertical]
  )

  const pct = `${(value * 100).toFixed(2)}%`

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!onChange) return
    let d = 0
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') d = step
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') d = -step
    else if (e.key === 'Home') {
      e.preventDefault()
      onChange(0)
      return
    } else if (e.key === 'End') {
      e.preventDefault()
      onChange(1)
      return
    } else return
    e.preventDefault()
    onChange(Math.min(1, Math.max(0, value + d)))
  }

  const railCls = variant === 'vol' ? 'vol-rail' : 'track-rail'
  const fillCls = variant === 'vol' ? 'vol-fill' : 'track-fill'

  return (
    <div
      ref={rootRef}
      className={vertical ? 'vol-track volv' : variant === 'vol' ? 'vol-track' : 'track'}
      data-keys="local"
      role="slider"
      tabIndex={0}
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(value * 100)}
      aria-orientation={vertical ? 'vertical' : 'horizontal'}
      onKeyDown={onKeyDown}
      onPointerDown={(e: PointerEvent<HTMLDivElement>) => {
        dragging.current = true
        e.currentTarget.setPointerCapture(e.pointerId)
        emit(e.clientX, e.clientY)
      }}
      onPointerMove={(e: PointerEvent<HTMLDivElement>) => {
        if (dragging.current) emit(e.clientX, e.clientY)
      }}
      onPointerUp={(e: PointerEvent<HTMLDivElement>) => {
        dragging.current = false
        e.currentTarget.releasePointerCapture(e.pointerId)
      }}
    >
      <div className={railCls}>
        <div
          className={fillCls}
          style={(vertical ? { height: pct } : { width: pct }) as CSSProperties}
        />
      </div>
      {variant === 'track' && <div className="track-knob" style={{ left: pct } as CSSProperties} />}
    </div>
  )
}