import { Columns2, Lock, Rows2, Type, Unlock } from 'lucide-react'
import type { CSSProperties } from 'react'

/** 桌面歌词样式控件。播放页浮层与设置页「桌面歌词」共用。 */
export interface LyricStyleProps {
  prefs: GuaqLyricPrefs
  /** 修改偏好（写 localStorage + 同步主进程浮窗，见 useLyricPrefs） */
  onApply: (patch: Partial<GuaqLyricPrefs>) => void
}

/**
 * 桌面歌词样式表单：锁定 / 单双行 / 译文 / 字号 / 主次句颜色 / 校准。
 *
 * 只负责表单，不负责「显示/隐藏浮窗」——那是播放控制，放在设置页的开关行里，
 * 浮层入口本身仍是左键直接开关、右键打开本表单。
 */
export default function LyricStyleControls({ prefs, onApply }: LyricStyleProps) {
  return (
    <div className="lyric-style-controls">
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
  )
}

/** 歌词时间校准滑块（偏移 -5s ~ +5s，步进 0.1s）。 */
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
