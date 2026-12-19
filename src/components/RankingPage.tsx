import { useEffect, useMemo, useRef, useState } from 'react'
import { Play } from 'lucide-react'
import { keyOf, usePlayer } from '../hooks/usePlayer'
import type { Song, Toplist } from '../hooks/usePlayer'
import { useScrollMask } from '../hooks/useScrollMask'
import SongRow from './SongRow'
import ListSkeleton from './ListSkeleton'
import PageHeader from './ui/PageHeader'
import Button from './ui/Button'
import Notice from './ui/Notice'
import EmptyState from './ui/EmptyState'
import Segmented from './ui/Segmented'

type ListStatus = 'idle' | 'loading' | 'done' | 'error' | 'empty'

/**
 * 上次离开排行榜时选中的榜单 id（进程内记忆）。
 * 不记的话，从排行榜切去队列/搜索再回来会重新落回第一个榜。
 */
let lastToplistId: number | null = null

/** 分段页签的展示顺序（与原型一致）；榜单目录里出现的新榜按原顺序追加在后面 */
const TAB_ORDER = ['热歌榜', '新歌榜', '原创榜', '飙升榜']

/**
 * 排行榜页：页头分段页签（热歌榜/新歌榜/原创榜/飙升榜）+ 播放全部 + 排名列表。
 * 榜单目录与歌曲仍走既有服务端接口（playlist 接口），不新增取数路径。
 */
export default function RankingPage() {
  const { fetchToplists, fetchToplistSongs, playSong, playList, favorites, toggleFavorite } =
    usePlayer()
  const [toplists, setToplists] = useState<Toplist[]>([])
  const [activeId, setActiveId] = useState<number | null>(() => lastToplistId)
  const [songs, setSongs] = useState<Song[]>([])
  const [status, setStatus] = useState<ListStatus>('idle')
  const seq = useRef(0)
  const [reloadToken, setReloadToken] = useState(0)

  // 载入榜单目录；载入后默认选中第一个（或恢复上次选中的榜）。
  useEffect(() => {
    let alive = true
    fetchToplists()
      .then((list) => {
        if (!alive) return
        if (list.length === 0) {
          setActiveId(null)
          setStatus('empty')
          return
        }
        const ordered = [...list].sort((a, b) => {
          const ia = TAB_ORDER.indexOf(a.name)
          const ib = TAB_ORDER.indexOf(b.name)
          return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib)
        })
        setToplists(ordered)
        setStatus('loading')
        setActiveId((prev) =>
          prev != null && ordered.some((t) => t.id === prev) ? prev : ordered[0].id,
        )
      })
      .catch(() => {
        if (!alive) return
        setStatus('error')
      })
    return () => {
      alive = false
    }
  }, [fetchToplists, reloadToken])

  // 拉取当前选中榜单的歌曲（activeId 变化时）。
  useEffect(() => {
    if (activeId == null || toplists.length === 0) return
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
  }, [activeId, fetchToplistSongs, reloadToken, toplists])

  useEffect(() => {
    if (activeId != null) lastToplistId = activeId
  }, [activeId])

  // 切换榜单：先置 loading、清空旧列表再改 activeId 触发拉取。
  const selectToplist = (id: number) => {
    if (id === activeId) return
    setSongs([])
    setStatus('loading')
    setActiveId(id)
  }

  const retry = () => {
    setStatus('loading')
    setReloadToken((k) => k + 1)
  }

  const currentName = useMemo(
    () => toplists.find((t) => t.id === activeId)?.name ?? '排行榜',
    [toplists, activeId],
  )

  const { ref: listRef, isScroll } = useScrollMask<HTMLDivElement>(
    `${status}|${activeId ?? 0}|${songs.length}`,
  )

  return (
    <section className="view-page rank-view" aria-label="排行榜">
      <PageHeader
        eyebrow="CHARTS"
        title="排行榜"
        subtitle="实时更新的人气榜单"
        meta={
          status === 'done' && songs.length > 0 ? `${currentName} · ${songs.length} 首` : undefined
        }
        actions={
          <>
            {toplists.length > 0 && (
              <Segmented<string>
                ariaLabel="切换排行榜"
                value={activeId != null ? String(activeId) : ''}
                onChange={(v) => selectToplist(Number(v))}
                options={toplists.map((t) => ({ value: String(t.id), label: t.name }))}
              />
            )}
            {status === 'done' && songs.length > 0 && (
              <Button
                variant="primary"
                size="sm"
                icon={<Play size={14} strokeWidth={2} fill="currentColor" />}
                aria-label={`播放当前排行榜全部 ${songs.length} 首`}
                onClick={() => playList(songs)}
              >
                播放全部
              </Button>
            )}
          </>
        }
      />

      <div className={`song-list rank-list${isScroll ? ' is-scroll' : ''}`} ref={listRef}>
        {(status === 'loading' || status === 'idle') && (
          <ListSkeleton
            rows={8}
            label={status === 'loading' ? '正在加载榜单歌曲…' : '正在加载榜单…'}
          />
        )}
        {status === 'error' && (
          <Notice
            tone="error"
            className="search-notice"
            action={
              <Button size="sm" variant="secondary" onClick={retry}>
                重试
              </Button>
            }
          >
            加载排行榜失败，检查网络后重试
          </Notice>
        )}
        {status === 'empty' && (
          <EmptyState
            title="榜单目录为空"
            desc="暂时没有可显示的排行榜，稍后再试"
            action={
              <Button size="sm" variant="secondary" onClick={retry}>
                重新加载
              </Button>
            }
          />
        )}
        {status === 'done' && songs.length === 0 && (
          <EmptyState title="这个榜单暂时没有歌曲" desc="换一个榜单看看" />
        )}

        {/* 只在完成态渲染歌曲：否则切榜时旧榜列表会继续留在页面上 */}
        {status === 'done' &&
          songs.map((s, i) => (
            <SongRow
              key={`${s.id}-${i}`}
              song={s}
              rank={i + 1}
              rankAccent
              liked={favorites.some((f) => keyOf(f) === keyOf(s))}
              onToggleLike={(song) => toggleFavorite(song)}
              onPlay={(song) => playSong(song)}
            />
          ))}
      </div>
    </section>
  )
}
