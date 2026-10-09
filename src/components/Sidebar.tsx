import { useState } from 'react'
import { Check, ListChecks, ListMusic, Trash2, X } from 'lucide-react'
import { formatTime, keyOf, usePlayer } from '../hooks/usePlayer'
import type { Song } from '../hooks/usePlayer'
import { coverUrl } from '../lib/mediaUrl'

/** 侧栏面板：播放队列。列表项可点击切歌；支持多选批量删除。 */
export default function Sidebar() {
  const { queue, currentSong, playing, loadAndPlay, removeManyFromQueue } = usePlayer()

  const list: Song[] = queue

  const [multi, setMulti] = useState(false)
  // 多选模式下勾选的歌曲复合主键
  const [selected, setSelected] = useState<Set<string>>(new Set())

  const enterMulti = () => {
    setMulti(true)
    setSelected(new Set())
  }
  const exitMulti = () => {
    setMulti(false)
    setSelected(new Set())
  }

  const toggleSelect = (key: string) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const toggleSelectAll = () => {
    setSelected((prev) =>
      prev.size === list.length ? new Set() : new Set(list.map((s) => keyOf(s))),
    )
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
          播放队列
        </span>
        <span className="sidebar-count">
          {multi ? `${selectedCount}/${list.length}` : list.length}
        </span>

        {list.length > 0 &&
          (multi ? (
            <>
              <button
                type="button"
                className="icon-btn ghost"
                title="全选"
                aria-label="全选"
                onClick={toggleSelectAll}
              >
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
              <button
                type="button"
                className="icon-btn ghost"
                title="退出多选"
                aria-label="退出多选"
                onClick={exitMulti}
              >
                <X size={14} strokeWidth={2} />
              </button>
            </>
          ) : (
            <button
              type="button"
              className="icon-btn ghost"
              title="多选删除"
              aria-label="多选删除"
              onClick={enterMulti}
            >
              <ListChecks size={14} strokeWidth={2} />
            </button>
          ))}
      </div>

      <div className="sidebar-list">
        {list.length === 0 ? (
          <p className="sidebar-empty">列表还是空的，去搜索页添加歌曲</p>
        ) : (
          list.map((s, i) => {
            const active = currentSong ? keyOf(currentSong) === keyOf(s) : false
            const checked = selected.has(keyOf(s))
            return (
              <div
                key={`${keyOf(s)}-${i}`}
                className={`row${active ? ' on' : ''}${multi ? ' multi' : ''}${multi && checked ? ' sel' : ''}`}
                role="button"
                tabIndex={0}
                onClick={() => {
                  if (multi) {
                    toggleSelect(keyOf(s))
                    return
                  }
                  loadAndPlay(s)
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    if (multi) toggleSelect(keyOf(s))
                    else loadAndPlay(s)
                  }
                }}
              >
                {multi && (
                  <span
                    className={`row-check${checked ? ' on' : ''}`}
                    onClick={(e) => {
                      e.stopPropagation()
                      toggleSelect(keyOf(s))
                    }}
                    aria-hidden="true"
                  >
                    {checked && <Check size={12} strokeWidth={3} />}
                  </span>
                )}
                <span className="row-thumb">
                  {s.cover ? <img src={coverUrl(s.cover)} alt="" /> : <i className="thumb-empty" />}
                  {active && playing && (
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
