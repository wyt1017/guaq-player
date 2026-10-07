import { useState } from 'react'
import { Check, ListChecks, ListMusic, Trash2, X } from 'lucide-react'
import { formatTime, usePlayer } from '../hooks/usePlayer'
import type { Song } from '../hooks/usePlayer'
import { coverUrl } from '../lib/mediaUrl'

interface SidebarProps {
  /** 'queue' 看播放队列，'likes' 看收藏 */
  tab: 'queue' | 'likes'
}

/** 侧栏面板：播放队列与收藏。列表项可点击切歌、悬停删除；队列支持多选批量删除。 */
export default function Sidebar({ tab }: SidebarProps) {
  const { queue, currentSong, playing, loadAndPlay, removeManyFromQueue, favorites } = usePlayer()

  const list: Song[] = tab === 'queue' ? queue : favorites
  const isQueue = tab === 'queue'

  const [multi, setMulti] = useState(false)
  // 多选模式下勾选的歌曲 id
  const [selected, setSelected] = useState<Set<number>>(new Set())

  const enterMulti = () => {
    setMulti(true)
    setSelected(new Set())
  }
  const exitMulti = () => {
    setMulti(false)
    setSelected(new Set())
  }

  const toggleSelect = (id: number) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const toggleSelectAll = () => {
    setSelected((prev) => (prev.size === list.length ? new Set() : new Set(list.map((s) => s.id))))
  }

  const deleteSelected = () => {
    if (selected.size === 0) return
    removeManyFromQueue([...selected])
    exitMulti()
  }

  const selectedCount = selected.size

  return (
    <aside className="sidebar">
      <div className="sidebar-head">
        <span className="sidebar-title">
          <ListMusic size={15} strokeWidth={2} />
          {isQueue ? '播放队列' : '我的收藏'}
        </span>
        <span className="sidebar-count">{multi ? `${selectedCount}/${list.length}` : list.length}</span>

        {isQueue &&
          list.length > 0 &&
          (multi ? (
            <>
              <button type="button" className="icon-btn ghost" title="全选" aria-label="全选" onClick={toggleSelectAll}>
                <Check size={14} strokeWidth={2} />
              </button>
              <button
                type="button"
                className="icon-btn ghost"
                title="删除选中"
                aria-label="删除选中"
                disabled={selectedCount === 0}
                onClick={deleteSelected}
              >
                <Trash2 size={14} strokeWidth={2} />
              </button>
              <button type="button" className="icon-btn ghost" title="退出多选" aria-label="退出多选" onClick={exitMulti}>
                <X size={14} strokeWidth={2} />
              </button>
            </>
          ) : (
            <button type="button" className="icon-btn ghost" title="多选删除" aria-label="多选删除" onClick={enterMulti}>
              <ListChecks size={14} strokeWidth={2} />
            </button>
          ))}
      </div>

      <div className="sidebar-list">
        {list.length === 0 ? (
          <p className="sidebar-empty">{isQueue ? '列表还是空的，去搜索页添加歌曲' : '还没有收藏的歌曲'}</p>
        ) : (
          list.map((s, i) => {
            const active = currentSong?.id === s.id
            const checked = selected.has(s.id)
            const inMulti = multi && isQueue
            return (
              <div
                key={`${s.id}-${i}`}
                className={`row${active ? ' on' : ''}${inMulti ? ' multi' : ''}${inMulti && checked ? ' sel' : ''}`}
                role="button"
                tabIndex={0}
                onClick={() => {
                  if (inMulti) {
                    toggleSelect(s.id)
                    return
                  }
                  // 队列与收藏的行点击都播放歌曲；不再用 toggleFavorite，
                  // 否则点一下收藏就被移除、从列表消失。
                  loadAndPlay(s)
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    if (inMulti) toggleSelect(s.id)
                    else loadAndPlay(s)
                  }
                }}
              >
                {inMulti && (
                  <span
                    className={`row-check${checked ? ' on' : ''}`}
                    onClick={(e) => {
                      e.stopPropagation()
                      toggleSelect(s.id)
                    }}
                    aria-hidden="true"
                  >
                    {checked && <Check size={12} strokeWidth={3} />}
                  </span>
                )}
                <span className="row-thumb">
                  {s.cover ? <img src={coverUrl(s.cover)} alt="" /> : <i className="thumb-empty" />}
                  {!inMulti && active && playing && (
                    <i className="row-eq playing" aria-hidden="true">
                      <i />
                      <i />
                      <i />
                    </i>
                  )}
                </span>
                <span className="row-main">
                  <b className="truncate">{s.name}</b>
                  <em className="truncate">
                    {s.artists}
                    {s.duration ? ` · ${formatTime(s.duration)}` : ''}
                  </em>
                </span>
              </div>
            )
          })
        )}
      </div>
    </aside>
  )
}