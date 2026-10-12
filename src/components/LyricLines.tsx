import { memo } from 'react'
import type { LyricLine } from '../hooks/usePlayer'

interface Props {
  lines: LyricLine[]
  /** 当前高亮行索引；-1 表示尚未开始 */
  active: number
}

/**
 * 歌词行列表。memo 后只在换歌（lines 变化）或换句（active 变化）时重渲染；
 * 播放进度 250ms 一次的高频 tick 不会重建全部歌词行元素。
 */
function LyricLinesImpl({ lines, active }: Props) {
  return (
    <div className="lyric-lines">
      {lines.map((l, i) => (
        <div
          key={`${l.time}-${i}`}
          className={`lyric-line${i === active ? ' on' : ''}${i < active ? ' past' : ''}`}
        >
          <span className="txt">{l.text}</span>
        </div>
      ))}
    </div>
  )
}

const LyricLines = memo(LyricLinesImpl)
export default LyricLines
