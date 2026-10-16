import { useEffect, useRef, useState } from 'react'
import { Loader2, Play } from 'lucide-react'
import { keyOf, usePlayer } from '../hooks/usePlayer'
import type { Song, Toplist } from '../hooks/usePlayer'
import SongRow from './SongRow'

type ListStatus = 'idle' | 'loading' | 'done' | 'error' | 'empty'

/**
 * 排行榜页：左侧选榜 → 右侧展示该榜歌曲，可播放 / 收藏 / 加入队列。
 * 榜单目录来自服务端内置清单，榜单歌曲复用 playlist 接口（榜即官方歌单）。
 */
export default function RankingPage() {
  const {
    fetchToplists,
    fetchToplistSongs,
    addToQueue,
    loadAndPlay,
    playList,
    favorites,
    toggleFavorite,
  } = usePlayer()
  const [toplists, setToplists] = useState<Toplist[]>([])
  const [activeId, setActiveId] = useState<number | null>(null)
  const [songs, setSongs] = useState<Song[]>([])
  const [status, setStatus] = useState<ListStatus>('idle')
  const seq = useRef(0)

  // 载入榜单目录；载入后默认选中第一个。目录为空或加载失败都置终态，
  // 避免永久停在 idle 的「正在加载榜单…」（空列表此前直接 return，就是这个坑）。
  useEffect(() => {
    let alive = true
    fetchToplists()
      .then((list) => {
        if (!alive) return
        if (list.length === 0) {
          setStatus('empty')
          return
        }
        setToplists(list)
        setStatus('loading')
        setActiveId((prev) => prev ?? list[0].id)
      })
      .catch(() => {
        if (!alive) return
        setStatus('error')
      })
    return () => {
      alive = false
    }
  }, [fetchToplists])

  // 拉取当前选中榜单的歌曲（activeId 变化时）。loading 态在触发处（点击/默认选中）同步置位，
  // 不在 effect 体内同步 setState，避免级联渲染（react-hooks/set-state-in-effect）
  useEffect(() => {
    if (activeId == null) return
    let alive = true
    const my = ++seq.current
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

  // 切换榜单：先置 loading 再改 activeId 触发拉取；点当前榜不重复置 loading
  const selectToplist = (id: number) => {
    if (id === activeId) return
    setStatus('loading')
    setActiveId(id)
  }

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
              onClick={() => selectToplist(t.id)}
            >
              <span className="toplist-item-name truncate">{t.name}</span>
            </button>
          ))}
        </aside>

        <div className="search-results ranking-results">
          {status === 'done' && songs.length > 0 && (
            <div className="list-head">
              <b className="truncate">
                {toplists.find((t) => t.id === activeId)?.name ?? '排行榜'}
              </b>
              <span className="list-count">{songs.length} 首</span>
              <button
                type="button"
                className="icon-btn solid play-all"
                title="播放全部"
                aria-label={`播放当前排行榜全部 ${songs.length} 首`}
                onClick={() => playList(songs)}
              >
                <Play size={15} strokeWidth={2} fill="currentColor" />
                <span>播放全部</span>
              </button>
            </div>
          )}
          {status === 'loading' && (
            <p className="search-empty">
              <Loader2 size={16} strokeWidth={2} className="search-spin" /> 加载榜单歌曲…
            </p>
          )}
          {status === 'error' && <p className="search-empty">加载排行榜失败，检查网络后重试</p>}
          {status === 'empty' && (
            <p className="search-empty">榜单目录为空，暂时没有可显示的排行榜</p>
          )}
          {status === 'idle' && <p className="search-empty">正在加载榜单…</p>}
          {status === 'done' && songs.length === 0 && (
            <p className="search-empty">这个榜单暂时没有歌曲</p>
          )}

          {songs.map((s, i) => (
            <SongRow
              key={`${s.id}-${i}`}
              song={s}
              rank={i + 1}
              liked={favorites.some((f) => keyOf(f) === keyOf(s))}
              onToggleLike={(song) => toggleFavorite(song)}
              onEnqueue={addToQueue}
              onPlay={(song) => loadAndPlay(song, undefined, true)}
            />
          ))}
        </div>
      </div>
    </section>
  )
}
