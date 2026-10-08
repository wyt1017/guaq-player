import { useEffect, useRef, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { keyOf, usePlayer } from '../hooks/usePlayer'
import type { Song, Toplist } from '../hooks/usePlayer'
import SongRow from './SongRow'

type ListStatus = 'idle' | 'loading' | 'done' | 'error'

/**
 * 排行榜页：左侧选榜 → 右侧展示该榜歌曲，可播放 / 收藏 / 加入队列。
 * 榜单目录来自服务端内置清单，榜单歌曲复用 playlist 接口（榜即官方歌单）。
 */
export default function RankingPage() {
  const { fetchToplists, fetchToplistSongs, addToQueue, loadAndPlay, favorites, toggleFavorite } = usePlayer()
  const [toplists, setToplists] = useState<Toplist[]>([])
  const [activeId, setActiveId] = useState<number | null>(null)
  const [songs, setSongs] = useState<Song[]>([])
  const [status, setStatus] = useState<ListStatus>('idle')
  const seq = useRef(0)

  // 载入榜单目录；载入后默认选中第一个
  useEffect(() => {
    let alive = true
    fetchToplists().then((list) => {
      if (!alive || list.length === 0) return
      setToplists(list)
      setActiveId((prev) => prev ?? list[0].id)
    })
    return () => {
      alive = false
    }
  }, [fetchToplists])

  // 拉取当前选中榜单的歌曲（activeId 变化时）
  useEffect(() => {
    if (activeId == null) return
    let alive = true
    const my = ++seq.current
    setStatus('loading')
    fetchToplistSongs(activeId)
      .then((list) => {
        if (!alive || my !== seq.current) return
        setSongs(list)
        setStatus('done')
      })
      .catch(() => {
        if (!alive || my !== seq.current) return
        setStatus('error')
      })
    return () => {
      alive = false
    }
  }, [activeId, fetchToplistSongs])

  return (
    <section className="ranking-page">
      <div className="ranking-body">
        <aside className="toplist-nav">
          <span className="toplist-nav-title">排行榜</span>
          {toplists.map((t) => (
            <button
              key={t.id}
              type="button"
              className={`toplist-item${activeId === t.id ? ' on' : ''}`}
              onClick={() => setActiveId(t.id)}
            >
              <span className="toplist-item-name truncate">{t.name}</span>
            </button>
          ))}
        </aside>

        <div className="search-results ranking-results">
          {status === 'loading' && (
            <p className="search-empty">
              <Loader2 size={16} strokeWidth={2} className="search-spin" /> 加载榜单歌曲…
            </p>
          )}
          {status === 'error' && <p className="search-empty">加载排行榜失败，检查网络后重试</p>}
          {status === 'idle' && <p className="search-empty">正在加载榜单…</p>}
          {status === 'done' && songs.length === 0 && <p className="search-empty">这个榜单暂时没有歌曲</p>}

          {songs.map((s, i) => (
            <SongRow
              key={`${s.id}-${i}`}
              song={s}
              rank={i + 1}
              liked={favorites.some((f) => keyOf(f) === keyOf(s))}
              onToggleLike={(song) => toggleFavorite(song)}
              onEnqueue={addToQueue}
              onPlay={(song) => loadAndPlay(song)}
            />
          ))}
        </div>
      </div>
    </section>
  )
}
