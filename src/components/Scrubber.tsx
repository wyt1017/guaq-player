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
  /**
   * 人类可读的当前值（如「1:23」/「60%」），供 aria-valuetext。
   * 仅靠 aria-valuenow=73 屏幕阅读器只会念「73」，用户无法判断这是时长还是百分比。
   */
  valueText?: string
  /**
   * 不可交互（如时长未知时的进度条）。为 true 时忽略拖拽与键盘，
   * 并从 tab 序中移出、对屏幕阅读器标记为 disabled——否则它仍是一个
   * 可聚焦的 slider，用户拖动/按键却毫无反应。
   */
  disabled?: boolean
}

/** 进度/音量条。传入 onChange 时可拖拽与键盘微调，否则仅作展示。 */
export default function Scrubber({
  value,
  onChange,
  variant = 'track',
  vertical = false,
  label,
  step = 0.05,
  valueText,
  disabled = false,
}: ScrubberProps) {
  const rootRef = useRef<HTMLDivElement>(null)
  const dragging = useRef(false)

  const emit = useCallback(
    (clientX: number, clientY: number) => {
      const el = rootRef.current
      if (!el || !onChange || disabled) return
      const r = el.getBoundingClientRect()
      if (vertical) {
        if (r.height <= 0) return
        onChange(Math.min(1, Math.max(0, 1 - (clientY - r.top) / r.height)))
      } else {
        if (r.width <= 0) return
        onChange(Math.min(1, Math.max(0, (clientX - r.left) / r.width)))
      }
    },
    [onChange, vertical, disabled],
  )

  const pct = `${(value * 100).toFixed(2)}%`

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!onChange || disabled) return
    let d: number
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
      role="slider"
      tabIndex={disabled ? -1 : 0}
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(value * 100)}
      aria-valuetext={valueText}
      aria-disabled={disabled || undefined}
      aria-orientation={vertical ? 'vertical' : 'horizontal'}
      onKeyDown={onKeyDown}
      onPointerDown={(e: PointerEvent<HTMLDivElement>) => {
        if (disabled) return
        dragging.current = true
        e.currentTarget.setPointerCapture(e.pointerId)
        emit(e.clientX, e.clientY)
      }}
      onPointerMove={(e: PointerEvent<HTMLDivElement>) => {
        if (dragging.current) emit(e.clientX, e.clientY)
      }}
      onPointerUp={(e: PointerEvent<HTMLDivElement>) => {
        dragging.current = false
        // 捕获可能已被系统释放（pointercancel 等），先判断再释放，避免抛错
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId)
        }
      }}
      // 指针捕获被系统中断（触控板手势 / 窗口失焦 / 右键菜单 / Alt+Tab）时浏览器
      // 发 pointercancel 而非 pointerup。若不处理，dragging 会一直为 true，之后
      // 鼠标移到滑杆上（不按键）也会改进度——即「幽灵拖拽」。
      onPointerCancel={() => {
        dragging.current = false
      }}
      onLostPointerCapture={() => {
        dragging.current = false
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
