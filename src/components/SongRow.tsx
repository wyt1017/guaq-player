import { Heart, Play, SkipForward, ThumbsDown } from 'lucide-react'
import { formatTime, sameSong, SOURCE_LABEL, usePlayer } from '../hooks/usePlayer'
import type { Song } from '../hooks/usePlayer'
import PlaylistMenu from './PlaylistMenu'
import UISongRow from './ui/SongRow'
import IconButton from './ui/IconButton'

/** 把去重后的多来源收成紧凑徽章：单来源直接显示平台名；多来源显示「N平台」 */
function sourceBadge(song: Song): { label: string; sources: NonNullable<Song['sources']> } {
  const list = song.sources ?? [{ id: song.id, source: song.source ?? 'netease' }]
  if (list.length === 1) {
    const s = list[0].source ?? 'netease'
    return { label: SOURCE_LABEL[s], sources: list }
  }
  return { label: `${list.length}平台`, sources: list }
}

interface SongRowProps {
  song: Song
  liked: boolean
  /** 普通行号（两位数补零）：日推/搜索结果 */
  index?: number
  /** 排行榜名次；传入时优先于 index，并可用 rankAccent 高亮前三 */
  rank?: number
  /** 排行榜前三名序号用强调色 */
  rankAccent?: boolean
  /** 单枚行内标记（兼容旧调用） */
  tag?: string
  /** 多枚行内标记（如日推的 熟悉/相似/曲风/探索） */
  tags?: string[]
  onToggleLike: (s: Song) => void
  onPlay: (s: Song) => void
  /** 不传则不渲染「不喜欢」按钮（只有日推需要负反馈） */
  onDislike?: (s: Song) => void
}

/**
 * 搜索 / 排行榜 / 日推共用的歌曲行：底层结构交给 ui/SongRow，
 * 这里只接业务动作（下一首播放、收藏、歌单、不喜欢、立即播放）。
 *
 * 保留全部既有入口：不喜欢（日推）、收藏、添加到歌单、下一首播放、立即播放；
 * 行点击本身 = 立即播放。
 */
export default function SongRow({
  song,
  liked,
  index,
  rank,
  rankAccent = false,
  tag,
  tags,
  onToggleLike,
  onPlay,
  onDislike,
}: SongRowProps) {
  const { playNext, currentSong } = usePlayer()
  const isCurrent = !!currentSong && sameSong(currentSong, song)
  const allTags = tags ?? (tag ? [tag] : [])
  const subtitle = `${song.artists}${song.duration ? ` · ${formatTime(song.duration)}` : ''}`

  return (
    <UISongRow
      role="button"
      tabIndex={0}
      playing={isCurrent}
      index={index}
      rank={rank}
      rankAccent={rankAccent}
      title={song.name}
      subtitle={subtitle}
      cover={song.cover}
      tags={
        <>
          {allTags.map((t) => (
            <span key={t} className="ui-pill">
              {t}
            </span>
          ))}
          <SourceBadges song={song} />
        </>
      }
      trailing={song.duration ? formatTime(song.duration) : '—'}
      actions={
        <>
          {onDislike && (
            <IconButton
              label="不喜欢，减少此类推荐"
              title="不喜欢，减少此类推荐"
              size="sm"
              className="row-act"
              onClick={() => onDislike(song)}
            >
              <ThumbsDown size={15} strokeWidth={2} />
            </IconButton>
          )}
          <IconButton
            label={liked ? '取消收藏' : '收藏'}
            title={liked ? '取消收藏' : '收藏'}
            size="sm"
            active={liked}
            className="row-act"
            onClick={() => onToggleLike(song)}
          >
            <Heart size={15} strokeWidth={2} fill={liked ? 'currentColor' : 'none'} />
          </IconButton>
          <PlaylistMenu song={song} />
          <IconButton
            label="下一首播放"
            title="下一首播放"
            size="sm"
            className="row-act"
            onClick={() => playNext(song)}
          >
            <SkipForward size={15} strokeWidth={2} />
          </IconButton>
          <IconButton
            label="立即播放"
            title="立即播放"
            size="sm"
            className="row-act solid"
            onClick={() => onPlay(song)}
          >
            <Play size={14} strokeWidth={2} fill="currentColor" />
          </IconButton>
        </>
      }
      onClick={() => onPlay(song)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onPlay(song)
        }
      }}
    />
  )
}

/** 来源徽章：去重后可能跨多平台，单来源显示平台名，多来源显示「N平台」+ 悬停列出 */
function SourceBadges({ song }: { song: Song }) {
  const { label, sources } = sourceBadge(song)
  if (sources.length <= 1) {
    const s = sources[0]?.source ?? 'netease'
    return <span className={`ui-src ui-src-${s}`}>{label}</span>
  }
  return (
    <span
      className="ui-src ui-src-multi"
      title={sources.map((x) => SOURCE_LABEL[x.source ?? 'netease']).join(' / ')}
    >
      {label}
    </span>
  )
}
