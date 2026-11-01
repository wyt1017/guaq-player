import { useState } from 'react'
import { Check, ListChecks, ListMusic, Trash2, X } from 'lucide-react'
import { formatTime, keyOf, usePlayer } from '../hooks/usePlayer'
import type { Song } from '../hooks/usePlayer'
import { coverUrl } from '../lib/mediaUrl'
import { useConfirm } from '../hooks/useConfirm'

/** 侧栏面板：播放队列。列表项可点击切歌；支持多选批量删除。 */
export default function Sidebar() {
  const { queue, currentSong, playing, loadAndPlay, removeManyFromQueue } = usePlayer()
  const { confirm, dialog } = useConfirm()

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
    setSelected((prev) => {
      // 只统计「当前列表里仍存在」的勾选项：队列可能在多选期间被外部改动
      //（自动跳歌、别处入队），直接比 prev.size 会让全选/反选判断错位。
      const inList = new Set(list.map((s) => keyOf(s)))
      const liveCount = [...prev].filter((k) => inList.has(k)).length
      return liveCount === list.length ? new Set() : new Set(inList)
    })
  }

  const deleteSelected = async () => {
    // 只删仍在队列里的勾选项（清掉因外部改动而失效的陈旧 key）
    const inList = new Set(list.map((s) => keyOf(s)))
    const keys = [...selected].filter((k) => inList.has(k))
    if (keys.length === 0) {
      exitMulti()
      return
    }
    // 批量删除不可撤销（队列不像歌单，删了就找不回来），多删时先确认。
    // 少量（<=3 首）不打断操作，符合常见播放器习惯。
    if (keys.length > 3) {
      const hasCurrent = currentSong ? keys.includes(keyOf(currentSong)) : false
      const sure = await confirm({
        title: `从队列删除 ${keys.length} 首？`,
        lines: hasCurrent
          ? ['其中包含正在播放的歌曲，删除后会继续播完，再切到下一首。', '此操作不可撤销。']
          : ['此操作不可撤销。'],
        confirmText: '删除',
        danger: true,
      })
      if (!sure) return
    }
    removeManyFromQueue(keys)
    exitMulti()
  }

  // 勾选计数按当前列表过滤，避免陈旧 key 让「已选 N 首」虚高
  const selectedCount = (() => {
    const inList = new Set(list.map((s) => keyOf(s)))
    return [...selected].filter((k) => inList.has(k)).length
  })()

  // 当前播放曲已被移出队列（删除当前曲后的「幽灵态」）：
  // 引擎会按续播约定让它播完再切歌，但列表里已无此行，用户看不到任何高亮，
  // 会以为「播的不是队列里的歌」。这里显式提示。
  const currentKey = currentSong ? keyOf(currentSong) : ''
  const currentOutOfQueue = !!currentSong && !list.some((s) => keyOf(s) === currentKey)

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
                onClick={() => void deleteSelected()}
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
        {/* 幽灵态提示：当前曲已不在队列（删除当前曲后按约定播完再切）。
            不放在 list.map 里，因为它不是队列成员，不该参与多选。 */}
        {currentOutOfQueue && currentSong && (
          <div className="row on ghost" aria-label="正在播放（已移出队列）">
            <span className="row-thumb">
              {currentSong.cover ? (
                <img src={coverUrl(currentSong.cover)} alt="" />
              ) : (
                <i className="thumb-empty" />
              )}
              {playing && (
                <i className="row-eq playing" aria-hidden="true">
                  <i />
                  <i />
                  <i />
                </i>
              )}
            </span>
            <span className="row-main">
              <b className="truncate">{currentSong.name}</b>
              <em className="truncate">
                {currentSong.artists}
                <span className="ghost-tag">已移出队列 · 播完自动切下一首</span>
              </em>
            </span>
          </div>
        )}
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
                  loadAndPlay(s, undefined, true)
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    if (multi) toggleSelect(keyOf(s))
                    else loadAndPlay(s, undefined, true)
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

      {dialog}
    </aside>
  )
}
