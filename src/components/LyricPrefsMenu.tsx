import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { Captions, Columns2, Lock, Rows2, Type, Unlock, X } from 'lucide-react'

interface Props {
  prefs: GuaqLyricPrefs
  /** 修改偏好（写 localStorage + 同步主进程浮窗，见 useLyricPrefs） */
  onApply: (patch: Partial<GuaqLyricPrefs>) => void
}

/**
 * 桌面歌词设置（重构 P3 步骤 2 从 NowPlaying 迁出，纯搬移）：
 * 触发按钮左键切显隐桌面歌词、右键/菜单键弹出样式面板（锁定、单双行、字号、配色）。
 * 菜单开合是纯 UI 状态，留在组件内部。
 *
 * 关闭方式：点击菜单外部、按 Esc、或点标题栏关闭按钮。
 * **不用 position:fixed 遮罩层**：本组件位于 .np-controls 内，而它是 .glass
 * （带 backdrop-filter），按规范会成为 fixed 定位后代的**包含块**——遮罩会被
 * 压缩到控制条内部（实测 739×160 而非整个视口），点窗口其它地方根本落不到它上面，
 * 菜单关不掉。改用 window 级 mousedown 监听（同 PlaylistMenu / LikesPage）。
 */
export default function LyricPrefsMenu({ prefs, onApply }: Props) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    // mousedown 而非 click：click 需在同一元素上完成按下+抬起，
    // 拖拽/选中文本后松开不会触发，菜单会赖着不走。
    const onDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [open])

  return (
    <div className="np-lyric-btn" ref={rootRef}>
      <button
        type="button"
        className="icon-btn ghost"
        title="桌面歌词 (L) · 右键设置"
        aria-label="切换桌面歌词（右键可设置样式）"
        onClick={() => window.guaq?.lyricToggle()}
        onContextMenu={(e) => {
          e.preventDefault()
          setOpen((v) => !v)
        }}
        onKeyDown={(e) => {
          // 键盘入口：菜单键 或 Shift+F10，等价于右键打开设置菜单
          if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
            e.preventDefault()
            setOpen((v) => !v)
          }
        }}
      >
        <Captions size={17} strokeWidth={2} />
      </button>

      {open && (
        <div
          className="lyric-menu glass-soft"
          role="dialog"
          aria-label="桌面歌词设置"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="lyric-menu-head">
            <span>桌面歌词设置</span>
            <button
              type="button"
              className="icon-btn ghost"
              aria-label="关闭"
              onClick={() => setOpen(false)}
            >
              <X size={14} />
            </button>
          </div>

          {/* 锁定 / 移动：锁定=鼠标穿透不挡操作；解锁=可拖动移动 */}
          <div className="lyric-field">
            <label>
              {prefs.locked ? <Lock size={13} /> : <Unlock size={13} />}
              {prefs.locked ? '锁定位置' : '可拖动移动'}
            </label>
            <button
              type="button"
              className={`seg toggle${prefs.locked ? ' on' : ''}`}
              onClick={() => onApply({ locked: !prefs.locked })}
            >
              {prefs.locked ? '已锁定' : '解锁拖动'}
            </button>
          </div>

          {/* 显示方式：单行/双行（仅桌面歌词浮窗） */}
          <div className="lyric-field">
            <label>显示方式</label>
            <div className="lyric-btnrow">
              <button
                type="button"
                className={`seg${prefs.mode === 'single' ? ' on' : ''}`}
                onClick={() => onApply({ mode: 'single' })}
              >
                <Rows2 size={13} />
                单行
              </button>
              <button
                type="button"
                className={`seg${prefs.mode === 'double' ? ' on' : ''}`}
                onClick={() => onApply({ mode: 'double' })}
              >
                <Columns2 size={13} />
                双行
              </button>
            </div>
          </div>

          {/* 译文：外语歌的主词下方显示翻译（数据来自服务端 tlyric） */}
          <div className="lyric-field">
            <label>显示译文</label>
            <button
              type="button"
              className={`seg toggle${prefs.showTrans ? ' on' : ''}`}
              aria-pressed={prefs.showTrans}
              onClick={() => onApply({ showTrans: !prefs.showTrans })}
            >
              {prefs.showTrans ? '已开启' : '已关闭'}
            </button>
          </div>

          {/* 字号 */}
          <div className="lyric-field">
            <label>
              <Type size={13} />
              字号 {prefs.fontSize}px
            </label>
            <input
              type="range"
              min={14}
              max={40}
              step={1}
              value={prefs.fontSize}
              onChange={(e) => {
                const v = Number(e.target.value)
                onApply({ fontSize: v })
              }}
            />
          </div>

          {/* 颜色：改为带文字标签的色块，避免纯圆钮太小点不中/无法外显 */}
          <div className="lyric-field">
            <label>当前句颜色</label>
            <div className="lyric-swatches">
              {[
                { c: '#ffffff', n: '白' },
                { c: '#ff5a5a', n: '红' },
                { c: '#ffb638', n: '橙' },
                { c: '#ffe65a', n: '黄' },
                { c: '#6bff5a', n: '绿' },
                { c: '#5adcff', n: '青' },
                { c: '#8ab4ff', n: '蓝' },
                { c: '#ff8adc', n: '粉' },
              ].map(({ c, n }) => (
                <button
                  key={c}
                  type="button"
                  className={`lyric-swatch-pick${prefs.cur === c ? ' active' : ''}`}
                  style={{ '--sw': c } as CSSProperties}
                  onClick={() => onApply({ cur: c })}
                >
                  <i className="sw-dot" style={{ background: c }} />
                  <span>{n}</span>
                </button>
              ))}
              <label className="lyric-picker lyric-picker-custom" title="自定义颜色">
                <input
                  type="color"
                  value={prefs.cur}
                  onChange={(e) => onApply({ cur: e.target.value })}
                />
                <i className="sw-dot" style={{ background: prefs.cur }} />
                <span>自定义</span>
              </label>
            </div>
          </div>
          <div className="lyric-field">
            <label>次要句颜色</label>
            <div className="lyric-swatches">
              {[
                { c: '#aab2bd', n: '灰' },
                { c: '#6b7280', n: '深灰' },
                { c: '#ff8a8a', n: '红' },
                { c: '#ffd48a', n: '杏' },
                { c: '#b7e8a6', n: '绿' },
                { c: '#a8d8ff', n: '蓝' },
                { c: '#c7b8ff', n: '紫' },
                { c: '#ffb8e2', n: '粉' },
              ].map(({ c, n }) => (
                <button
                  key={c}
                  type="button"
                  className={`lyric-swatch-pick dim${prefs.dim === c ? ' active' : ''}`}
                  style={{ '--sw': c } as CSSProperties}
                  onClick={() => onApply({ dim: c })}
                >
                  <i className="sw-dot" style={{ background: c }} />
                  <span>{n}</span>
                </button>
              ))}
              <label className="lyric-picker lyric-picker-custom" title="自定义颜色">
                <input
                  type="color"
                  value={prefs.dim}
                  onChange={(e) => onApply({ dim: e.target.value })}
                />
                <i className="sw-dot" style={{ background: prefs.dim }} />
                <span>自定义</span>
              </label>
            </div>
          </div>

          {/* 歌词时间校准：嵌入 offset 仍不准时整体平移高亮时机 */}
          <LyricOffsetControl offset={prefs.offset} onApply={(v) => onApply({ offset: v })} />

          <p className="lyric-menu-tip">解锁后可拖动歌词浮窗到任意位置</p>
        </div>
      )}
    </div>
  )
}

/** 歌词时间校准滑块（偏移 -5s ~ +5s，步进 0.1s）。导出供非桌面端也可复用。 */
export function LyricOffsetControl({
  offset,
  onApply,
}: {
  offset: number
  onApply: (v: number) => void
}) {
  return (
    <div className="lyric-field">
      <label>
        歌词校准{' '}
        {offset > 0
          ? `提前 ${offset.toFixed(1)}s`
          : offset < 0
            ? `延后 ${(-offset).toFixed(1)}s`
            : '关闭'}
      </label>
      <input
        type="range"
        min={-5}
        max={5}
        step={0.1}
        value={offset}
        onChange={(e) => onApply(Number(e.target.value))}
      />
    </div>
  )
}
