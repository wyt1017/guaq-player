import { forwardRef, useRef } from 'react'
import type { HTMLAttributes, ReactNode } from 'react'
import CoverThumb from '../CoverThumb'

export interface UISongRowProps extends Omit<HTMLAttributes<HTMLDivElement>, 'title'> {
  title: string
  subtitle?: ReactNode
  cover?: string
  /** 序号（排行榜/队列） */
  rank?: number
  /** 普通行号（日推/收藏，两位数补零） */
  index?: number
  /** 排名前三使用强调色（排行榜） */
  rankAccent?: boolean
  /** 行内标签（来源、日推通道、播放中） */
  tags?: ReactNode
  /** 行尾操作区（hover/focus 显现，仍占位避免跳动） */
  actions?: ReactNode
  /** 最右侧时长/元信息 */
  trailing?: ReactNode
  /** 自定义首列（如多选勾选框），传了就替代序号/播放律动 */
  leading?: ReactNode
  /** 拖拽手柄（队列排序），放在最左侧独立一列 */
  grip?: ReactNode
  /** 当前播放行：高亮 + 播放律动（无自定义 leading 时） */
  playing?: boolean
  /** 多选选中态 */
  selected?: boolean
}

/**
 * 歌曲行基础件：封面 + 标题/副标题 + 标签 + 操作 + 时长。
 *
 * 固定 58px 高（SearchPage 虚拟滚动按 ROW_STEP=58 计算），列表内部滚动，
 * 页面本身不滚动。播放态高亮使用封面取色，不写死颜色。
 */
const UISongRow = forwardRef<HTMLDivElement, UISongRowProps>(function UISongRow(
  {
    title,
    subtitle,
    cover,
    rank,
    index,
    rankAccent = false,
    tags,
    actions,
    trailing,
    leading,
    grip,
    playing = false,
    selected = false,
    className,
    onClick,
    ...rest
  },
  ref,
) {
  // 操作区最近一次按下(pointerdown)的时间戳：按下与松开若因布局位移落在不同元素上，
  // 浏览器会把 click 派发到公共祖先（整行），操作区自己的 stopPropagation 拦不到——
  // 这会让「下一首播放」误触发行 onClick（直接点歌播放）。见 ui.css `.ui-row-actions`。
  const actionPressAt = useRef(0)

  const lead =
    leading !== undefined ? (
      leading
    ) : playing ? (
      <span className="ui-row-eq" aria-label="正在播放">
        <i />
        <i />
        <i />
      </span>
    ) : rank !== undefined ? (
      <span className={`ui-row-rank${rankAccent && rank <= 3 ? ' accent' : ''}`}>{rank}</span>
    ) : (
      <span className="ui-row-index">{String(index ?? 1).padStart(2, '0')}</span>
    )

  return (
    <div
      ref={ref}
      className={`ui-song-row${grip ? ' has-grip' : ''}${playing ? ' is-playing' : ''}${
        selected ? ' is-selected' : ''
      }${className ? ` ${className}` : ''}`}
      onClick={(e) => {
        // 400ms 内的操作区按下视为操作区点击的「逃逸 click」，吞掉，绝不触发整行播放。
        if (actionPressAt.current && performance.now() - actionPressAt.current < 400) {
          actionPressAt.current = 0
          return
        }
        onClick?.(e)
      }}
      {...rest}
    >
      {grip && <span className="ui-row-grip">{grip}</span>}
      <span className="ui-row-lead">{lead}</span>
      <CoverThumb cover={cover} name={title} className="ui-row-cover" />
      <span className="ui-row-main">
        <span className="ui-row-title">{title}</span>
        {subtitle && <span className="ui-row-sub">{subtitle}</span>}
      </span>
      <span className="ui-row-tags">{tags}</span>
      <span
        className="ui-row-actions"
        onMouseDown={() => {
          actionPressAt.current = performance.now()
        }}
        onClick={(e) => {
          actionPressAt.current = 0
          e.stopPropagation()
        }}
        onKeyDown={(e) => e.stopPropagation()}
      >
        {actions}
      </span>
      <span className="ui-row-trail">{trailing}</span>
    </div>
  )
})

export default UISongRow
