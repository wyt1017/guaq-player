import { memo } from 'react'
import type { LyricLine } from '../hooks/usePlayer'

interface Props {
  lines: LyricLine[]
  /** 当前高亮行索引；-1 表示尚未开始 */
  active: number
  /** 是否显示译文（服务端 tlyric，外语歌用） */
  showTrans: boolean
}

/**
 * 歌词行列表。memo 后只在换歌（lines 变化）、换句（active 变化）或译文开关
 * 变化时重渲染；播放进度 250ms 一次的高频 tick 不会重建全部歌词行元素。
 *
 * 当前行只做「整行变亮」（.lyric-line.on 的纯色），没有行内逐字点亮效果；
 * 本组件只负责把结构渲染出来。
 */
function LyricLinesImpl({ lines, active, showTrans }: Props) {
  return (
    <div className="lyric-lines">
      {lines.map((l, i) => (
        <div
          key={`${l.time}-${i}`}
          className={`lyric-line${i === active ? ' on' : ''}${i < active ? ' past' : ''}`}
        >
          <span className="txt">{l.text}</span>
          {/* 译文只在主词行下方渲染，样式弱化；无译文时该行不占位 */}
          {showTrans && l.trans && <span className="trans">{l.trans}</span>}
        </div>
      ))}
    </div>
  )
}

const LyricLines = memo(LyricLinesImpl)
export default LyricLines
