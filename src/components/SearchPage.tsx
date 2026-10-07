import { useEffect, useRef, useState } from 'react'
import { ListPlus, Loader2, Play, Search } from 'lucide-react'
import { formatTime, usePlayer } from '../hooks/usePlayer'
import type { Song } from '../hooks/usePlayer'
import { coverUrl } from '../lib/mediaUrl'

type Status = 'idle' | 'loading' | 'done' | 'error'

const DEBOUNCE_MS = 420

/** 搜索页：输入 → 防抖 → 结果列表，每项提供「播放」与「加入队列」 */
export default function SearchPage() {
  const { searchSongs, addToQueue, loadAndPlay, favorites, toggleFavorite } = usePlayer()
  const [keyword, setKeyword] = useState('')
  const [results, setResults] = useState<Song[]>([])
  const [status, setStatus] = useState<Status>('idle')
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // 只认最后一次请求的结果，避免慢返回的旧结果覆盖新结果
  const seq = useRef(0)

  useEffect(() => {
    const kw = keyword.trim()
    if (timer.current) clearTimeout(timer.current)

    if (!kw) {
      setResults([])
      setStatus('idle')
      return
    }

    setStatus('loading')
    const my = ++seq.current
    timer.current = setTimeout(() => {
      searchSongs(kw)
        .then((list) => {
          if (my !== seq.current) return
          setResults(list)
          setStatus('done')
        })
        .catch(() => {
          if (my !== seq.current) return
          setStatus('error')
        })
    }, DEBOUNCE_MS)

    return () => {
      if (timer.current) clearTimeout(timer.current)
    }
  }, [keyword, searchSongs])

  return (
    <section className="search-page">
      <div className="search-box glass">
        <Search size={17} strokeWidth={2} aria-hidden="true" />
        <input
          className="search-input"
          value={keyword}
          onChange={(e) => setKeyword(e.target.value)}
          placeholder="搜索歌曲、歌手"
          aria-label="搜索歌曲"
        />
        {status === 'loading' && <Loader2 size={16} strokeWidth={2} className="search-spin" aria-hidden="true" />}
      </div>

      <div className="search-results">
        {status === 'error' && <p className="search-empty">搜索失败，检查网络后重试</p>}
        {status === 'done' && results.length === 0 && <p className="search-empty">没找到「{keyword.trim()}」相关的歌曲</p>}
        {status === 'idle' && <p className="search-empty">输入关键词开始搜索</p>}

        {results.map((s, i) => {
          const liked = favorites.some((f) => f.id === s.id)
          return (
            <div key={`${s.id}-${i}`} className="row search-row">
              <span className="row-thumb">
                {s.cover ? <img src={coverUrl(s.cover)} alt="" /> : <i className="thumb-empty" />}
              </span>
              <span className="row-main">
                <b className="truncate">{s.name}</b>
                <em className="truncate">
                  {s.artists}
                  {s.duration ? ` · ${formatTime(s.duration)}` : ''}
                </em>
              </span>
              <span className="search-actions">
                <button
                  type="button"
                  className={`icon-btn ghost${liked ? ' on' : ''}`}
                  title={liked ? '取消收藏' : '收藏'}
                  aria-label={liked ? '取消收藏' : '收藏'}
                  onClick={() => toggleFavorite(s.id, s)}
                >
                  <span aria-hidden="true">{liked ? '♥' : '♡'}</span>
                </button>
                <button
                  type="button"
                  className="icon-btn ghost"
                  title="加入队列"
                  aria-label="加入队列"
                  onClick={() => addToQueue(s)}
                >
                  <ListPlus size={16} strokeWidth={2} />
                </button>
                <button
                  type="button"
                  className="icon-btn solid"
                  title="立即播放"
                  aria-label="立即播放"
                  onClick={() => loadAndPlay(s)}
                >
                  <Play size={15} strokeWidth={2} fill="currentColor" />
                </button>
              </span>
            </div>
          )
        })}
      </div>
    </section>
  )
}