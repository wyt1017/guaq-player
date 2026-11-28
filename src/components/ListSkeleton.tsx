/**
 * 列表加载骨架：搜索页 / 排行榜共用。
 *
 * 为什么不用一行「正在加载…」：这两个列表一屏能放十来行，等结果时如果只留一行小字，
 * 页面会先塌成一小条、结果到了再撑开，用户视线要重新找位置（布局跳动）。
 * 骨架按真实行高占位，加载完成时行在原地替换，视觉上不跳。
 *
 * aria-live 只播报一句「正在搜索/加载」，骨架本身对读屏器隐藏（aria-hidden），
 * 否则读屏器会把一堆没有语义的方块念成内容。
 */
interface Props {
  rows?: number
  label?: string
}

export default function ListSkeleton({ rows = 6, label = '正在加载…' }: Props) {
  return (
    <div className="list-skeleton" role="status" aria-live="polite">
      <span className="sr-only">{label}</span>
      {Array.from({ length: rows }, (_, i) => (
        <div className="sk-row" key={i} aria-hidden="true">
          <span className="sk-thumb" />
          <span className="sk-main">
            <span className="sk-line sk-line-title" />
            <span className="sk-line sk-line-sub" />
          </span>
        </div>
      ))}
    </div>
  )
}
