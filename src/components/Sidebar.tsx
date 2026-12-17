import { Fragment, useEffect, useRef, useState } from 'react'
import { Check, GripVertical, ListChecks, ListMusic, Trash2, X } from 'lucide-react'
import { formatTime, keyOf, usePlayer } from '../hooks/usePlayer'
import type { Song } from '../hooks/usePlayer'
import { coverUrl } from '../lib/mediaUrl'
import { PLAY_MODE_LABEL } from '../lib/playMode'
import { matchShortcut } from '../lib/shortcuts'
import { useConfirm } from '../hooks/useConfirm'
import EmptyState from './ui/EmptyState'
import Button from './ui/Button'

/** 侧栏面板：播放队列。列表项可点击切歌；支持多选批量删除与一键清空。 */
export default function Sidebar({ onOpenSearch }: { onOpenSearch: () => void }) {
  const {
    queue,
    currentSong,
    playing,
    mode,
    cycleMode,
    loadAndPlay,
    moveQueueItem,
    removeManyFromQueue,
    clearQueue,
  } = usePlayer()
  const { confirm, dialog } = useConfirm()

  const list: Song[] = queue

  const [multi, setMulti] = useState(false)
  // 多选模式下勾选的歌曲复合主键
  const [selected, setSelected] = useState<Set<string>>(new Set())
  // 拖拽排序：dragKey 是正在拖的曲目主键，dropAt 记录落点在线前还是线后
  const [dragKey, setDragKey] = useState<string | null>(null)
  const [dropAt, setDropAt] = useState<{ key: string; after: boolean } | null>(null)
  // 拖拽结束浏览器仍可能补一个 click；不拦会把「放下」误当成「点这首歌播放」
  const suppressClickRef = useRef(false)
  // 键盘排序后要回到同一行，不能把焦点丢到 body（否则连按第二次 Alt+↓ 没反应）
  const pendingFocusKey = useRef<string | null>(null)
  // 当前播放行：长队列打开时需要自动滚到它，否则用户只看到前十首
  const activeRowRef = useRef<HTMLDivElement>(null)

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
      // 文案必须分情况：原句不论删几首都说「会继续播完，再切到下一首」，
      // 但把队列删空时实际是「立刻停播」（实测：确认后 1 秒内变为未在播放）。
      // 承诺与实际相反，比不说更糟。
      const deletingAll = keys.length === list.length
      const lines = deletingAll
        ? [
            hasCurrent ? '队列会被清空，正在播放的歌会立即停止。' : '队列会被清空。',
            '此操作不可撤销。',
          ]
        : hasCurrent
          ? ['其中包含正在播放的歌曲，删除后会继续播完，再切到下一首。', '此操作不可撤销。']
          : ['此操作不可撤销。']
      const sure = await confirm({
        title: `从队列删除 ${keys.length} 首？`,
        lines,
        confirmText: '删除',
        danger: true,
      })
      if (!sure) return
    }
    removeManyFromQueue(keys)
    exitMulti()
  }

  /** 一键清空：原先要「多选 → 全选 → 删除」四步，且界面上根本没有「清空」这个词 */
  const clearAll = async () => {
    if (list.length === 0) return
    const sure = await confirm({
      title: `清空队列（${list.length} 首）？`,
      lines: [
        currentSong ? '队列会被清空，正在播放的歌会立即停止。' : '队列里的歌会全部移除。',
        '此操作不可撤销。',
      ],
      confirmText: '清空',
      danger: true,
    })
    if (!sure) return
    exitMulti()
    clearQueue()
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

  // 进入队列页时把正在播放的那一首滚进视野（只做一次，不在每次切歌时抢滚动条）：
  // 队列页是切 tab 重新挂载的，这一次正好覆盖「我打开队列想看看现在放到哪了」。
  useEffect(() => {
    activeRowRef.current?.scrollIntoView({ block: 'nearest' })
  }, [])

  // 键盘排序后把焦点还给同一首歌所在的新行。data-queue-key 是稳定主键，
  // 不能按「第几行」找——排序后行号已经变了。
  useEffect(() => {
    const key = pendingFocusKey.current
    if (!key) return
    pendingFocusKey.current = null
    const row = document.querySelector<HTMLElement>(
      `.sidebar .row[data-queue-key="${CSS.escape(key)}"]`,
    )
    row?.focus()
  }, [queue])

  const clearDrag = () => {
    setDragKey(null)
    setDropAt(null)
  }

  /** 落点 → 「插到谁前面」；目标行已不在队列时返回 undefined，按无操作处理 */
  const beforeKeyForDrop = (targetKey: string, after: boolean): string | null | undefined => {
    const idx = list.findIndex((s) => keyOf(s) === targetKey)
    if (idx === -1) return undefined
    if (!after) return targetKey
    return idx + 1 < list.length ? keyOf(list[idx + 1]) : null
  }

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

        {/* 队列按什么顺序播必须能看见：顺序播放与列表循环是两个档位，
            只靠播放页那个图标的话，用户在队列页删歌/排序时完全不知道会不会回卷。
            多选模式下隐藏：那一行要塞「全选 / 删除 / 退出」三个按钮，宽度不够。 */}
        {!multi && (
          <button
            type="button"
            className="sidebar-mode"
            title={`播放模式：${PLAY_MODE_LABEL[mode]}（点击切换）`}
            aria-label={`播放模式：${PLAY_MODE_LABEL[mode]}，点击切换`}
            onClick={() => cycleMode()}
          >
            {PLAY_MODE_LABEL[mode]}
          </button>
        )}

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
            <>
              <button type="button" className="sidebar-clear" onClick={() => void clearAll()}>
                清空
              </button>
              <button
                type="button"
                className="icon-btn ghost"
                title="多选删除"
                aria-label="多选删除"
                onClick={enterMulti}
              >
                <ListChecks size={14} strokeWidth={2} />
              </button>
            </>
          ))}
      </div>

      <div
        className="sidebar-list"
        onDragOver={(e) => {
          // 拖到列表上下边缘时自动滚动，否则长队列里没法把歌拖到屏幕外
          if (!dragKey) return
          e.preventDefault()
          const el = e.currentTarget
          const rect = el.getBoundingClientRect()
          const edge = 44
          if (e.clientY < rect.top + edge) el.scrollTop -= 16
          else if (e.clientY > rect.bottom - edge) el.scrollTop += 16
        }}
        onDrop={(e) => {
          // 只有落在列表空白处才走这里（行上的 drop 会 stopPropagation）：
          // 空白区 = 队尾
          if (!dragKey) return
          e.preventDefault()
          const key = dragKey
          clearDrag()
          moveQueueItem(key, null)
        }}
      >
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
          // 空态必须给一个能点的下一步：原文案「去搜索页添加歌曲」是纯文本，
          // 用户得自己回到顶部那排图标里找（体验审查 U2-5）。
          <EmptyState
            title="列表还是空的"
            action={
              <Button size="sm" variant="secondary" onClick={onOpenSearch}>
                去搜索页找歌
              </Button>
            }
          />
        ) : (
          list.map((s, i) => {
            const k = keyOf(s)
            const active = currentSong ? keyOf(currentSong) === k : false
            const checked = selected.has(k)
            const canDrag = !multi && list.length > 1
            const dragging = dragKey === k
            const dropBefore = dropAt?.key === k && !dropAt.after
            const dropAfter = dropAt?.key === k && dropAt.after
            return (
              <Fragment key={`${k}-${i}`}>
                <div
                  data-queue-key={k}
                  ref={active ? activeRowRef : undefined}
                  draggable={canDrag}
                  className={`row${active ? ' on' : ''}${multi ? ' multi' : ''}${multi && checked ? ' sel' : ''}${dragging ? ' dragging' : ''}${dropBefore ? ' drop-before' : ''}${dropAfter ? ' drop-after' : ''}`}
                  role="button"
                  tabIndex={0}
                  aria-keyshortcuts={canDrag ? 'Alt+Shift+ArrowUp Alt+Shift+ArrowDown' : undefined}
                  onDragStart={(e) => {
                    if (!canDrag) return
                    setDragKey(k)
                    setDropAt(null)
                    // 拖拽结束浏览器可能补一个 click，先标记；dragend 后一帧再放开
                    suppressClickRef.current = true
                    e.dataTransfer.effectAllowed = 'move'
                    e.dataTransfer.setData('text/plain', k)
                  }}
                  onDragEnd={() => {
                    clearDrag()
                    setTimeout(() => {
                      suppressClickRef.current = false
                    }, 0)
                  }}
                  onDragOver={(e) => {
                    if (!dragKey) return
                    // 不 stopPropagation：让外层 .sidebar-list 继续做边缘自动滚动
                    e.preventDefault()
                    if (k === dragKey) {
                      setDropAt(null)
                      return
                    }
                    const rect = e.currentTarget.getBoundingClientRect()
                    const after = e.clientY > rect.top + rect.height / 2
                    setDropAt((prev) =>
                      prev?.key === k && prev.after === after ? prev : { key: k, after },
                    )
                  }}
                  onDrop={(e) => {
                    if (!dragKey || !dropAt) return
                    e.preventDefault()
                    e.stopPropagation()
                    const key = dragKey
                    const beforeKey = beforeKeyForDrop(dropAt.key, dropAt.after)
                    clearDrag()
                    // 目标行在拖拽期间消失时 beforeKey 为 undefined：不做「移到队尾」的兜底
                    if (beforeKey !== undefined) moveQueueItem(key, beforeKey)
                  }}
                  onClick={() => {
                    if (suppressClickRef.current) return
                    if (multi) {
                      toggleSelect(k)
                      return
                    }
                    loadAndPlay(s, undefined, true)
                  }}
                  onKeyDown={(e) => {
                    // Alt+Shift+↑/↓ 是拖拽的键盘等价操作（键位定义在 lib/shortcuts）；
                    // 排序后焦点回到同一首歌，否则连按第二次会落到 body 上。
                    const queueAction = canDrag ? matchShortcut(e, 'queue') : null
                    if (queueAction === 'queueUp' || queueAction === 'queueDown') {
                      e.preventDefault()
                      if (queueAction === 'queueUp' && i > 0) {
                        pendingFocusKey.current = k
                        if (!moveQueueItem(k, keyOf(list[i - 1]))) pendingFocusKey.current = null
                      } else if (queueAction === 'queueDown' && i < list.length - 1) {
                        const before = i + 2 < list.length ? keyOf(list[i + 2]) : null
                        pendingFocusKey.current = k
                        if (!moveQueueItem(k, before)) pendingFocusKey.current = null
                      }
                      return
                    }
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      if (multi) toggleSelect(k)
                      else loadAndPlay(s, undefined, true)
                    }
                  }}
                >
                  {canDrag && (
                    <span
                      className="row-grip"
                      title="拖动排序；也可 Alt+Shift+↑ / Alt+Shift+↓"
                      aria-hidden="true"
                    >
                      <GripVertical size={13} strokeWidth={2} />
                    </span>
                  )}
                  {multi && (
                    <span
                      className={`row-check${checked ? ' on' : ''}`}
                      onClick={(e) => {
                        e.stopPropagation()
                        toggleSelect(k)
                      }}
                      aria-hidden="true"
                    >
                      {checked && <Check size={12} strokeWidth={3} />}
                    </span>
                  )}
                  <span className="row-thumb">
                    {s.cover ? (
                      <img src={coverUrl(s.cover)} alt="" draggable={false} />
                    ) : (
                      <i className="thumb-empty" />
                    )}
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
                {/* 当前曲之后才是「接下来」：与网易云队列页的「正在播放 / 待播放」分组同义。
                  当前曲在队尾时不渲染（下面没有内容可标）。 */}
                {active && i < list.length - 1 && (
                  <div className="queue-group-label" aria-hidden="true">
                    接下来播放
                  </div>
                )}
              </Fragment>
            )
          })
        )}
      </div>

      {dialog}
    </aside>
  )
}
