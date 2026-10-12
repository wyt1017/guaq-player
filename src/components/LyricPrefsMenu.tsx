import { useState, type CSSProperties } from 'react'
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
 */
export default function LyricPrefsMenu({ prefs, onApply }: Props) {
  const [open, setOpen] = useState(false)

  return (
    <div className="np-lyric-btn">
      {open && (
        <div className="lyric-menu-backdrop" aria-hidden="true" onClick={() => setOpen(false)} />
      )}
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
        <div className="lyric-menu glass-soft" onClick={(e) => e.stopPropagation()}>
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

          {/* 单行 / 双行 */}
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

          <p className="lyric-menu-tip">解锁后可拖动歌词浮窗到任意位置</p>
        </div>
      )}
    </div>
  )
}
