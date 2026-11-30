import { useEffect, useRef, useState } from 'react'
import { Play } from 'lucide-react'
import { keyOf, usePlayer } from '../hooks/usePlayer'
import type { Song, Toplist } from '../hooks/usePlayer'
import SongRow from './SongRow'
import ListSkeleton from './ListSkeleton'
import PageHeader from './ui/PageHeader'
import Button from './ui/Button'
import Notice from './ui/Notice'
import EmptyState from './ui/EmptyState'

type ListStatus = 'idle' | 'loading' | 'done' | 'error' | 'empty'

/**
 * 上次离开排行榜时选中的榜单 id（进程内记忆）。
 * 不记的话，从排行榜切去队列/搜索再回来会重新落回第一个榜，
 * 用户得再找一次刚才在看的榜。
 */
let lastToplistId: number | null = null

/**
 * 排行榜页：左侧选榜 → 右侧展示该榜歌曲，可播放 / 收藏 / 加入队列。
 * 榜单目录来自服务端内置清单，榜单歌曲复用 playlist 接口（榜即官方歌单）。
 */
export default function RankingPage() {
  const {
    fetchToplists,
    fetchToplistSongs,
    addToQueue,
    playSong,
    playList,
    favorites,
    toggleFavorite,
  } = usePlayer()
  const [toplists, setToplists] = useState<Toplist[]>([])
  const [activeId, setActiveId] = useState<number | null>(() => lastToplistId)
  const [songs, setSongs] = useState<Song[]>([])
  const [status, setStatus] = useState<ListStatus>('idle')
  const seq = useRef(0)
  // 重试令牌：失败后自增，让两个取数 effect 重新跑一遍（不额外造一套请求函数）
  const [reloadToken, setReloadToken] = useState(0)

  // 载入榜单目录；载入后默认选中第一个。目录为空或加载失败都置终态，
  // 避免永久停在 idle 的「正在加载榜单…」（空列表此前直接 return，就是这个坑）。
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
        setToplists(list)
        setStatus('loading')
        // 恢复上次选中的榜；若该榜已不存在（榜单目录变了）则回落到第一个
        setActiveId((prev) => (prev != null && list.some((t) => t.id === prev) ? prev : list[0].id))
      })
      .catch(() => {
        if (!alive) return
        setStatus('error')
      })
    return () => {
      alive = false
    }
  }, [fetchToplists, reloadToken])

  // 拉取当前选中榜单的歌曲（activeId 变化时）。loading 态在触发处（点击/默认选中）同步置位，
  // 不在 effect 体内同步 setState，避免级联渲染（react-hooks/set-state-in-effect）。
  // 必须等榜单目录到位再拉：恢复上次榜单时 activeId 在首帧就有值，
  // 不拦会让它先按旧 id 发一次请求（目录里已没有该榜时白跑一趟并闪错误）。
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

  // 记住当前榜单，供下次挂载时恢复
  useEffect(() => {
    if (activeId != null) lastToplistId = activeId
  }, [activeId])

  // 切换榜单：先置 loading、清空旧列表再改 activeId 触发拉取。
  // 不清空的话，点另一个榜时旧榜歌曲仍然排在「加载中」下面，用户会以为点错了。
  const selectToplist = (id: number) => {
    if (id === activeId) return
    setSongs([])
    setStatus('loading')
    setActiveId(id)
  }

  // 失败/空目录的重试：置 loading 后让 effect 重跑；若目录本身失败，activeId 仍为空，
  // 第一个 effect 会重新拉目录并选中第一个榜。
  const retry = () => {
    setStatus('loading')
    setReloadToken((k) => k + 1)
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

        <div className="ranking-main">
          <PageHeader
            title={toplists.find((t) => t.id === activeId)?.name ?? '排行榜'}
            meta={status === 'done' && songs.length > 0 ? `${songs.length} 首` : undefined}
            actions={
              status === 'done' && songs.length > 0 ? (
                <Button
                  variant="primary"
                  size="sm"
                  icon={<Play size={15} strokeWidth={2} fill="currentColor" />}
                  aria-label={`播放当前排行榜全部 ${songs.length} 首`}
                  onClick={() => playList(songs)}
                >
                  播放全部
                </Button>
              ) : undefined
            }
          />

          <div className="search-results ranking-results">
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
                  liked={favorites.some((f) => keyOf(f) === keyOf(s))}
                  onToggleLike={(song) => toggleFavorite(song)}
                  onEnqueue={addToQueue}
                  onPlay={(song) => playSong(song)}
                />
              ))}
          </div>
        </div>
      </div>
    </section>
  )
}
