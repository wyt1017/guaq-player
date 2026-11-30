import { Heart, ListPlus, Play, SkipForward, ThumbsDown } from 'lucide-react'
import { formatTime, SOURCE_LABEL, usePlayer } from '../hooks/usePlayer'
import type { Song } from '../hooks/usePlayer'
import { coverUrl } from '../lib/mediaUrl'
import PlaylistMenu from './PlaylistMenu'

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
  /** 排行榜名次；不传则不渲染序号 */
  rank?: number
  /**
   * 额外的行内标记（如日推的「探索」徽章）。可选，不传时与原有行为完全一致，
   * 因此搜索/排行/收藏三处调用不受影响。
   */
  tag?: string
  onToggleLike: (s: Song) => void
  onEnqueue: (s: Song) => void
  onPlay: (s: Song) => void
  /**
   * 「不喜欢」按钮的回调。不传则不渲染该按钮——
   * 只有日推页需要负反馈，搜索/排行/收藏页保持原样。
   */
  onDislike?: (s: Song) => void
}

/** 搜索页 / 排行榜共用的歌曲行：封面 + 信息 + 收藏/歌单/入队/播放 */
export default function SongRow({
  song,
  liked,
  rank,
  tag,
  onToggleLike,
  onEnqueue,
  onPlay,
  onDislike,
}: SongRowProps) {
  // 「下一首播放」直接用引擎动作：它是单一动作，不需要每个页面各传一遍回调
  const { playNext } = usePlayer()
  return (
    <div className="row search-row">
      {rank !== undefined && <span className="row-rank">{rank}</span>}
      <span className="row-thumb">
        {song.cover ? <img src={coverUrl(song.cover)} alt="" /> : <i className="thumb-empty" />}
      </span>
      <span className="row-main">
        <span className="row-title">
          <b className="truncate">{song.name}</b>
          <SourceBadges song={song} />
          {tag && <em className="row-tag">{tag}</em>}
        </span>
        <em className="truncate">
          {song.artists}
          {song.duration ? ` · ${formatTime(song.duration)}` : ''}
        </em>
      </span>
      <span className="search-actions">
        {onDislike && (
          <button
            type="button"
            className="icon-btn ghost"
            title="不喜欢，减少此类推荐"
            aria-label="不喜欢，减少此类推荐"
            onClick={() => onDislike(song)}
          >
            <ThumbsDown size={15} strokeWidth={2} />
          </button>
        )}
        <button
          type="button"
          className={`icon-btn ghost${liked ? ' on' : ''}`}
          title={liked ? '取消收藏' : '收藏'}
          aria-label={liked ? '取消收藏' : '收藏'}
          aria-pressed={liked}
          onClick={() => onToggleLike(song)}
        >
          <Heart size={15} strokeWidth={2} fill={liked ? 'currentColor' : 'none'} />
        </button>
        <PlaylistMenu song={song} />
        <button
          type="button"
          className="icon-btn ghost"
          title="下一首播放"
          aria-label="下一首播放"
          onClick={() => playNext(song)}
        >
          <SkipForward size={16} strokeWidth={2} />
        </button>
        <button
          type="button"
          className="icon-btn ghost"
          title="加入队列"
          aria-label="加入队列"
          onClick={() => onEnqueue(song)}
        >
          <ListPlus size={16} strokeWidth={2} />
        </button>
        <button
          type="button"
          className="icon-btn solid"
          title="立即播放"
          aria-label="立即播放"
          onClick={() => onPlay(song)}
        >
          <Play size={15} strokeWidth={2} fill="currentColor" />
        </button>
      </span>
    </div>
  )
}

/** 来源徽章：去重后可能跨多平台，单来源显示平台色块，多来源显示「N平台」+ 悬停列出 */
function SourceBadges({ song }: { song: Song }) {
  const { label, sources } = sourceBadge(song)
  if (sources.length <= 1) {
    const s = sources[0]?.source ?? 'netease'
    return <em className={`src-badge src-${s}`}>{label}</em>
  }
  return (
    <em
      className="src-badge src-multi"
      title={sources.map((x) => SOURCE_LABEL[x.source ?? 'netease']).join(' / ')}
    >
      {label}
    </em>
  )
}
