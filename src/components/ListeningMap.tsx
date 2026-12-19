import type { CSSProperties, ReactNode } from 'react'
import { CalendarClock, LayoutGrid, Moon } from 'lucide-react'
import { fmtDuration } from '../lib/playStats'
import type { ListeningMap as ListeningMapData } from '../lib/playStats'

/** 一周七天，索引与 getListeningMap 的 weekday 对齐（0 = 周一） */
const WEEKDAYS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日']
const HOURS = Array.from({ length: 24 }, (_, h) => h)
/** 图例的 5 档，与 cellStyle 的分档口径保持一致 */
const LEGEND_RATIOS = [0.16, 0.34, 0.52, 0.7, 1]

/**
 * 强度(0~1) → 格子背景。
 *
 * 用 `--guaq-accent` 而不是写死颜色：该令牌由 useCoverPalette 随当前封面写入，
 * 于是这张图天然跟随封面取色，与整页光影同源。
 *
 * 分 5 档而不是线性插值：玻璃底本身很暗，低值区的线性插值肉眼几乎分不出来；
 * 最低档保底 34% 透明度，保证「只听过一点」也能看见。
 */
function cellStyle(ratio: number): CSSProperties {
  if (!(ratio > 0)) return { background: 'rgba(255, 255, 255, 0.035)' }
  const level = Math.min(5, Math.max(1, Math.ceil(ratio * 5)))
  const pct = 34 + (level - 1) * 16.5 // 34 / 50.5 / 67 / 83.5 / 100
  return {
    background: `color-mix(in srgb, var(--guaq-accent) ${pct}%, rgba(255, 255, 255, 0.035))`,
  }
}

/** 格子的悬停提示。空格子也给文案，避免鼠标划过时「什么都没有」 */
function cellLabel(weekday: number, hour: number, seconds: number): string {
  const slot = `${WEEKDAYS[weekday]} ${hour}:00–${hour}:59`
  return seconds > 0 ? `${slot} 听了 ${fmtDuration(seconds)}` : `${slot} 没有收听`
}

/**
 * 收听时间地图：24 小时（横轴）× 7 天（纵轴）的累计收听时长热力图。
 *
 * 纯展示组件：数据由 `getListeningMap()` 一次性算好（`matrix` 已按周几聚合），
 * 这里不做任何统计，只负责把秒数映射成颜色与文案。
 *
 * 图表本体用 `role="img"` + `aria-label`：168 个格子逐个报读只会变成噪音，
 * 而「哪个时段听得最多 / 深夜听了多久」这两条结论已写在 aria-label 与下方摘要里。
 */
export default function ListeningMap({
  data,
  compact = false,
}: {
  data: ListeningMapData
  /** 紧凑模式：嵌进统计页底部卡片的页签里，不再套一层玻璃卡片与完整页脚 */
  compact?: boolean
}) {
  const { matrix, maxSeconds, activeDays, lateNightSeconds, peak } = data

  if (!compact && maxSeconds <= 0) {
    return (
      <section className="lmap glass-soft">
        <header className="lmap-head">
          <h2 className="lmap-title">
            <LayoutGrid size={14} strokeWidth={2} />
            收听时间地图
          </h2>
        </header>
        <p className="lmap-empty">
          这一版才开始记录「几点在听」——旧记录只有按天的聚合，回填不出小时。 再听几首，这张「24 小时
          × 7 天」的分布图就会自己长出来。
        </p>
      </section>
    )
  }

  if (compact && maxSeconds <= 0) {
    return (
      <p className="lmap-empty lmap-empty-compact">
        再听几首，这里会长出你的「24 小时 × 7 天」收听时段地图。
      </p>
    )
  }

  const cells: ReactNode[] = []
  for (let weekday = 0; weekday < 7; weekday++) {
    cells.push(
      <span key={`w-${weekday}`} className="lmap-wlabel" aria-hidden="true">
        {WEEKDAYS[weekday]}
      </span>,
    )
    for (let hour = 0; hour < 24; hour++) {
      const seconds = matrix[weekday][hour]
      cells.push(
        <span
          key={`c-${weekday}-${hour}`}
          className="lmap-cell"
          style={cellStyle(seconds / maxSeconds)}
          title={cellLabel(weekday, hour, seconds)}
        />,
      )
    }
  }

  const peakText = peak
    ? `最常在${WEEKDAYS[peak.weekday]}${peak.hour}:00 收听，累计 ${fmtDuration(peak.seconds)}`
    : ''
  const ariaLabel = `收听时间地图：覆盖 ${activeDays} 天；${peakText}；深夜 0 到 6 点累计收听 ${fmtDuration(lateNightSeconds)}。`

  const grid = (
    <div className="lmap-chart" role="img" aria-label={ariaLabel}>
      <div className="lmap-grid">
        <span className="lmap-corner" aria-hidden="true" />
        {HOURS.map((h) => (
          <span key={`h-${h}`} className="lmap-hlabel" aria-hidden="true">
            {h % 3 === 0 ? h : ''}
          </span>
        ))}
        {cells}
      </div>
    </div>
  )

  // 紧凑模式嵌进统计页底部卡片的「时段」页签：只保留方格图与一行摘要
  if (compact) {
    return (
      <div className="lmap lmap-compact">
        {grid}
        <div className="lmap-mini-foot">
          {peak ? (
            <span>
              峰值 <b>{`${WEEKDAYS[peak.weekday]} ${peak.hour}:00`}</b>
            </span>
          ) : null}
          <span>
            深夜 0–6 点 <b>{lateNightSeconds > 0 ? fmtDuration(lateNightSeconds) : '还没有'}</b>
          </span>
          <span>
            覆盖 <b>{activeDays}</b> 天
          </span>
        </div>
      </div>
    )
  }

  return (
    <section className="lmap glass-soft">
      <header className="lmap-head">
        <h2 className="lmap-title">
          <LayoutGrid size={14} strokeWidth={2} />
          收听时间地图
        </h2>
        <p className="lmap-sub">
          横轴为一天的 0–23 点，纵轴为周一到周日；格子越亮，该时段累计听得越久
        </p>
      </header>

      {grid}

      <div className="lmap-foot">
        <div className="lmap-stats">
          {peak && (
            <span className="lmap-stat">
              <CalendarClock size={12} strokeWidth={2} />
              峰值 <b>{`${WEEKDAYS[peak.weekday]} ${peak.hour}:00`}</b> ·{' '}
              {fmtDuration(peak.seconds)}
            </span>
          )}
          <span className="lmap-stat">
            <Moon size={12} strokeWidth={2} />
            深夜 0–6 点 <b>{lateNightSeconds > 0 ? fmtDuration(lateNightSeconds) : '还没有'}</b>
          </span>
          <span className="lmap-stat">
            覆盖 <b>{activeDays}</b> 天
          </span>
        </div>
        <span className="lmap-legend" aria-hidden="true">
          少
          {LEGEND_RATIOS.map((r) => (
            <i key={r} className="lmap-swatch" style={cellStyle(r)} />
          ))}
          多
        </span>
      </div>
    </section>
  )
}
