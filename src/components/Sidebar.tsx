import { Fragment, useEffect, useRef, useState } from 'react'
import {
  Check,
  GripVertical,
  ListChecks,
  ListMusic,
  ListOrdered,
  Plus,
  Repeat,
  Repeat1,
  Shuffle,
  Trash2,
  X,
} from 'lucide-react'
import { formatTime, keyOf, usePlayer } from '../hooks/usePlayer'
import type { PlayMode } from '../hooks/usePlayer'
import { PLAY_MODE_LABEL } from '../lib/playMode'
import { matchShortcut } from '../lib/shortcuts'
import { useConfirm } from '../hooks/useConfirm'
import { useScrollMask } from '../hooks/useScrollMask'
import EmptyState from './ui/EmptyState'
import Button from './ui/Button'
import IconButton from './ui/IconButton'
import Chip from './ui/Chip'
import Notice from './ui/Notice'
import PageHeader from './ui/PageHeader'
import UISongRow from './ui/SongRow'

const MODE_ICON: Record<PlayMode, typeof ListOrdered> = {
  order: ListOrdered,
  repeat: Repeat,
  shuffle: Shuffle,
  loop: Repeat1,
}

/** 队列页副标题里把「会不会回卷」讲清楚：顺序播放到队尾就停，列表循环回卷。 */
const MODE_HINT: Record<PlayMode, string> = {
  order: '顺序播放，到队尾停止',
  repeat: '列表循环，播完回卷',
  shuffle: '随机播放',
  loop: '单曲循环',
}

function defaultPlaylistName(): string {
  const d = new Date()
  return `播放队列 ${d.getMonth() + 1}/${d.getDate()}`
}

/**
 * 播放队列页：页头说明 + 保存为歌单/清空 + 模式入口 + 排名列表。
 *
 * 列表项可点击切歌；支持多选批量删除、一键清空、拖拽排序与键盘排序
 * （Alt+Shift+↑/↓，键位真源在 lib/shortcuts）。当前播放行高亮并带「播放中」标签；
 * 当前曲被移出队列时保留「幽灵行」提示，避免用户以为播错了歌。
 */
export default function Sidebar({ onOpenSearch }: { onOpenSearch: () => void }) {
  const {
    queue,
    currentSong,
    mode,
    cycleMode,
    loadAndPlay,
    moveQueueItem,
    removeManyFromQueue,
    clearQueue,
    createPlaylist,
    addManyToPlaylist,
  } = usePlayer()
  const { confirm, dialog } = useConfirm()

  const list = queue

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
  // 保存为歌单：页头下方展开一条轻量输入条，不弹系统对话框
  const [saveOpen, setSaveOpen] = useState(false)
  const [saveName, setSaveName] = useState('')
  const [saveNotice, setSaveNotice] = useState('')
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(
    () => () => {
      if (saveTimer.current) clearTimeout(saveTimer.current)
    },
    [],
  )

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
      const inList = new Set(list.map((s) => keyOf(s)))
      const liveCount = [...prev].filter((k) => inList.has(k)).length
      return liveCount === list.length ? new Set() : new Set(inList)
    })
  }

  const deleteSelected = async () => {
    const inList = new Set(list.map((s) => keyOf(s)))
    const keys = [...selected].filter((k) => inList.has(k))
    if (keys.length === 0) {
      exitMulti()
      return
    }
    // 批量删除不可撤销，多删（>3 首）时先确认；少量不打断操作。
    if (keys.length > 3) {
      const hasCurrent = currentSong ? keys.includes(keyOf(currentSong)) : false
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

  /** 一键清空：队列不可撤销，始终二次确认 */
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

  const showSaveNotice = (text: string) => {
    setSaveNotice(text)
    if (saveTimer.current) clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(() => {
      saveTimer.current = null
      setSaveNotice('')
    }, 2800)
  }

  const toggleSave = () => {
    setSaveOpen((v) => {
      const next = !v
      if (next) setSaveName(defaultPlaylistName())
      return next
    })
  }

  const commitSave = () => {
    const name = saveName.trim()
    if (!name || list.length === 0) return
    const pl = createPlaylist(name)
    if (!pl) return
    const added = addManyToPlaylist(pl.id, list)
    setSaveOpen(false)
    setSaveName('')
    showSaveNotice(
      added === list.length
        ? `已保存为歌单「${pl.name}」（${added} 首）`
        : `已保存为歌单「${pl.name}」（新增 ${added} 首，${list.length - added} 首已存在）`,
    )
  }

  // 勾选计数按当前列表过滤，避免陈旧 key 让「已选 N 首」虚高
  const selectedCount = (() => {
    const inList = new Set(list.map((s) => keyOf(s)))
    return [...selected].filter((k) => inList.has(k)).length
  })()

  // 当前播放曲已被移出队列（删除当前曲后的「幽灵态」）
  const currentKey = currentSong ? keyOf(currentSong) : ''
  const currentOutOfQueue = !!currentSong && !list.some((s) => keyOf(s) === currentKey)

  // 进入队列页时把正在播放的那一首滚进视野（只做一次）
  useEffect(() => {
    activeRowRef.current?.scrollIntoView({ block: 'nearest' })
  }, [])

  // 键盘排序后把焦点还给同一首歌所在的新行
  useEffect(() => {
    const key = pendingFocusKey.current
    if (!key) return
    pendingFocusKey.current = null
    const row = document.querySelector<HTMLElement>(
      `.queue-list .ui-song-row[data-queue-key="${CSS.escape(key)}"]`,
    )
    row?.focus()
  }, [queue])

  const { ref: listRef, isScroll } = useScrollMask<HTMLDivElement>(
    `${list.length}|${multi}|${selectedCount}|${currentOutOfQueue ? 1 : 0}|${saveNotice ? 1 : 0}`,
  )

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

  const ModeIcon = MODE_ICON[mode]

  const headerActions = multi ? (
    list.length > 0 ? (
      <>
        <IconButton label="全选" title="全选" onClick={toggleSelectAll}>
          <Check size={15} strokeWidth={2} />
        </IconButton>
        <IconButton
          label="删除选中"
          title="删除选中"
          disabled={selectedCount === 0}
          onClick={() => void deleteSelected()}
        >
          <Trash2 size={15} strokeWidth={2} />
        </IconButton>
        <IconButton label="退出多选" title="退出多选" onClick={exitMulti}>
          <X size={15} strokeWidth={2} />
        </IconButton>
      </>
    ) : undefined
  ) : (
    <>
      <Chip
        icon={<ModeIcon size={13} strokeWidth={2} />}
        title={`播放模式：${PLAY_MODE_LABEL[mode]}（点击切换）`}
        onClick={() => cycleMode()}
      >
        {PLAY_MODE_LABEL[mode]}
      </Chip>
      <Button
        size="sm"
        variant="secondary"
        icon={<Plus size={14} strokeWidth={2} />}
        disabled={list.length === 0}
        onClick={toggleSave}
      >
        保存为歌单
      </Button>
      <Button
        size="sm"
        variant="secondary"
        icon={<Trash2 size={14} strokeWidth={2} />}
        disabled={list.length === 0}
        onClick={() => void clearAll()}
      >
        清空
      </Button>
      {list.length > 0 && (
        <IconButton label="多选删除" title="多选删除" onClick={enterMulti}>
          <ListChecks size={15} strokeWidth={2} />
        </IconButton>
      )}
    </>
  )

  return (
    <section className="view-page queue-view" aria-label="播放队列">
      <PageHeader
        eyebrow="UP NEXT"
        title="播放队列"
        subtitle={`正在播放列表 · 共 ${list.length} 首 · ${PLAY_MODE_LABEL[mode]}（${MODE_HINT[mode]}）`}
        meta={multi ? `已选 ${selectedCount} / ${list.length}` : undefined}
        actions={headerActions}
      />

      {saveOpen && !multi && (
        <form
          className="queue-savebar glass-soft"
          onSubmit={(e) => {
            e.preventDefault()
            commitSave()
          }}
        >
          <span className="queue-savebar-label">保存为歌单</span>
          <input
            className="queue-savebar-input"
            autoFocus
            value={saveName}
            maxLength={20}
            placeholder="歌单名称，回车确认"
            aria-label="新歌单名称"
            onChange={(e) => setSaveName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setSaveOpen(false)
            }}
          />
          <Button
            type="submit"
            size="sm"
            variant="primary"
            disabled={!saveName.trim() || list.length === 0}
          >
            保存
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setSaveOpen(false)}>
            取消
          </Button>
        </form>
      )}

      {saveNotice && (
        <Notice tone="success" className="queue-notice">
          {saveNotice}
        </Notice>
      )}

      <div
        className={`song-list queue-list${isScroll ? ' is-scroll' : ''}`}
        ref={listRef}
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
          // 只有落在列表空白处才走这里（行上的 drop 会 stopPropagation）：空白区 = 队尾
          if (!dragKey) return
          e.preventDefault()
          const key = dragKey
          clearDrag()
          moveQueueItem(key, null)
        }}
      >
        {/* 幽灵态提示：当前曲已不在队列，不参与多选/拖拽 */}
        {currentOutOfQueue && currentSong && (
          <UISongRow
            className="queue-ghost"
            playing
            title={currentSong.name}
            subtitle={`${currentSong.artists} · 已移出队列 · 播完自动切下一首`}
            cover={currentSong.cover}
            tags={
              <>
                <span className="ui-pill accent">播放中</span>
                <span className="ui-pill">已移出队列</span>
              </>
            }
            trailing={currentSong.duration ? formatTime(currentSong.duration) : '—'}
          />
        )}

        {list.length === 0 ? (
          <EmptyState
            icon={<ListMusic size={34} strokeWidth={1.7} />}
            title="列表还是空的"
            desc="从搜索、日推或排行榜点「下一首播放」，或直接点一首歌开始播放"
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
            const rowClass = `queue-row${dragging ? ' dragging' : ''}${
              dropBefore ? ' drop-before' : ''
            }${dropAfter ? ' drop-after' : ''}`
            return (
              <Fragment key={`${k}-${i}`}>
                <UISongRow
                  ref={active ? activeRowRef : undefined}
                  data-queue-key={k}
                  className={rowClass}
                  role="button"
                  tabIndex={0}
                  draggable={canDrag}
                  aria-keyshortcuts={canDrag ? 'Alt+Shift+ArrowUp Alt+Shift+ArrowDown' : undefined}
                  playing={active}
                  selected={multi && checked}
                  index={i + 1}
                  grip={
                    canDrag ? (
                      <span title="拖动排序；也可 Alt+Shift+↑ / Alt+Shift+↓" aria-hidden="true">
                        <GripVertical size={13} strokeWidth={2} />
                      </span>
                    ) : undefined
                  }
                  leading={
                    multi ? (
                      <span
                        className={`ui-row-check${checked ? ' on' : ''}`}
                        onClick={(e) => {
                          e.stopPropagation()
                          toggleSelect(k)
                        }}
                        aria-hidden="true"
                      >
                        {checked && <Check size={12} strokeWidth={3} />}
                      </span>
                    ) : undefined
                  }
                  title={s.name}
                  subtitle={s.artists}
                  cover={s.cover}
                  tags={active ? <span className="ui-pill accent">播放中</span> : undefined}
                  trailing={s.duration ? formatTime(s.duration) : '—'}
                  onDragStart={(e) => {
                    if (!canDrag) return
                    setDragKey(k)
                    setDropAt(null)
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
                    // 不 stopPropagation：让外层 .queue-list 继续做边缘自动滚动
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
                    // Alt+Shift+↑/↓ 是拖拽的键盘等价操作（键位定义在 lib/shortcuts）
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
                />
                {/* 当前曲之后才是「接下来」：当前曲在队尾时不渲染 */}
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
    </section>
  )
}
