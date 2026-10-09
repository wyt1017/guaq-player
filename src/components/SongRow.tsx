import { Heart, ListPlus, Play } from 'lucide-react'
import { formatTime, SOURCE_LABEL } from '../hooks/usePlayer'
import type { Song } from '../hooks/usePlayer'
import { coverUrl } from '../lib/mediaUrl'
import PlaylistMenu from './PlaylistMenu'

interface SongRowProps {
  song: Song
  liked: boolean
  /** 排行榜名次；不传则不渲染序号 */
  rank?: number
  onToggleLike: (s: Song) => void
  onEnqueue: (s: Song) => void
  onPlay: (s: Song) => void
}

/** 搜索页 / 排行榜共用的歌曲行：封面 + 信息 + 收藏/歌单/入队/播放 */
export default function SongRow({
  song,
  liked,
  rank,
  onToggleLike,
  onEnqueue,
  onPlay,
}: SongRowProps) {
  return (
    <div className="row search-row">
      {rank !== undefined && <span className="row-rank">{rank}</span>}
      <span className="row-thumb">
        {song.cover ? <img src={coverUrl(song.cover)} alt="" /> : <i className="thumb-empty" />}
      </span>
      <span className="row-main">
        <span className="row-title">
          <b className="truncate">{song.name}</b>
          <em className={`src-badge src-${song.source ?? 'netease'}`}>
            {song.source ? SOURCE_LABEL[song.source] : SOURCE_LABEL.netease}
          </em>
        </span>
        <em className="truncate">
          {song.artists}
          {song.duration ? ` · ${formatTime(song.duration)}` : ''}
        </em>
      </span>
      <span className="search-actions">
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
