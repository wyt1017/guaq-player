import { useEffect, useRef, useState } from 'react'
import {
  Check,
  FolderPlus,
  Heart,
  ListChecks,
  ListMusic,
  ListPlus,
  Pencil,
  Play,
  Plus,
  Trash2,
  X,
} from 'lucide-react'
import { formatTime, keyOf, sameSong, usePlayer } from '../hooks/usePlayer'
import type { Song } from '../hooks/usePlayer'
import { coverUrl } from '../lib/mediaUrl'
import PlaylistMenu from './PlaylistMenu'
import { useConfirm } from '../hooks/useConfirm'
import PageHeader from './ui/PageHeader'
import Button from './ui/Button'
import EmptyState from './ui/EmptyState'
import Notice from './ui/Notice'

/** 「我的收藏」的虚拟 id：收藏列表(favorites)即默认歌单 */
const FAV_ID = '__fav'

/**
 * 上次离开收藏页时正在看的歌单（进程内记忆）。
 * 没有它时，用户只是去队列确认一下正在放什么，切回来就又被弹回「我的收藏」，
 * 得重新点一次歌单——与搜索页同一个问题。
 */
let lastActivePlaylistId: string | null = null

/** 歌单右键菜单的定位状态（fixed 定位，坐标已收进视口内） */
interface CtxMenu {
  pid: string
  x: number
  y: number
}

/**
 * 收藏页：我的收藏 + 自建歌单。
 * 点 ♥ 收藏的歌默认进「我的收藏」；再通过行内「添加到歌单」归类到自建歌单。
 * 同一首歌可同时属于多张歌单。自建歌单支持右键菜单（重命名 / 删除）。
 * 删除歌曲（单曲/批量）一律先弹确认；多选模式支持批量入队、批量归类、批量删除。
 */
export default function LikesPage({ onOpenSearch }: { onOpenSearch: () => void }) {
  const {
    favorites,
    playlists,
    currentSong,
    playing,
    loadAndPlay,
    playList,
    toggleFavorite,
    createPlaylist,
    deletePlaylist,
    renamePlaylist,
    removeFromPlaylist,
    addManyToQueue,
    addManyToPlaylist,
    removeManyFromFavorites,
    removeManyFromPlaylist,
  } = usePlayer()

  // 当前查看的歌单；「我的收藏」不存在于 playlists，用虚拟 id 表示。
  // 初值取上次离开时的歌单，但要先确认它还在（云端同步/别处删除后不能恢复到幽灵歌单）。
  const [selectedId, setSelectedId] = useState<string>(() => {
    const prev = lastActivePlaylistId
    if (!prev) return FAV_ID
    if (prev === FAV_ID) return FAV_ID
    return playlists.some((p) => p.id === prev) ? prev : FAV_ID
  })
  const [creating, setCreating] = useState(false)
  const [newName, setNewName] = useState('')
  // 右键菜单与重命名（重命名复用新建的胶囊输入框样式，原位替换 chip）
  const [ctxMenu, setCtxMenu] = useState<CtxMenu | null>(null)
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null)
  const ctxRef = useRef<HTMLDivElement>(null)
  const { confirm, dialog } = useConfirm()

  // 批量操作状态（对齐队列页 Sidebar 的多选交互：勾选框 + 行选中态）
  const [multi, setMulti] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [batchPlOpen, setBatchPlOpen] = useState(false)
  const batchPlRef = useRef<HTMLSpanElement>(null)
  const [batchNotice, setBatchNotice] = useState('')
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  // 歌单可能在页面打开期间被云端同步/别处删掉：此时 selectedId 会变成幽灵 id。
  // 用派生值兜底回「我的收藏」，而不是把用户留在一个不存在的歌单上
  // （标题回退成「我的收藏」、列表却为空，是最难解释的那种错位）。
  const activePl = playlists.find((p) => p.id === selectedId) ?? null
  const activeId = selectedId === FAV_ID || activePl ? selectedId : FAV_ID

  const list: Song[] = activeId === FAV_ID ? favorites : (activePl?.songs ?? [])
  const activeName = activeId === FAV_ID ? '我的收藏' : (activePl?.name ?? '我的收藏')

  // 记住当前歌单，供下次挂载时恢复
  useEffect(() => {
    lastActivePlaylistId = activeId
  }, [activeId])

  // 切换歌单时清空勾选：否则在 A 歌单勾中的 key 会悄悄带到 B 歌单，
  // 批量删除/归类时作用到用户没看见的歌上。
  const prevActiveRef = useRef(activeId)
  useEffect(() => {
    if (prevActiveRef.current === activeId) return
    prevActiveRef.current = activeId
    setMulti(false)
    setSelected(new Set())
    setBatchPlOpen(false)
    setBatchNotice('')
  }, [activeId])

  // 右键菜单：点外部或按 Esc 关闭（菜单自身区域内的 mousedown 不关，保证点击可达）
  useEffect(() => {
    if (!ctxMenu) return
    const onDown = (e: MouseEvent) => {
      if (!ctxRef.current?.contains(e.target as Node)) setCtxMenu(null)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setCtxMenu(null)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [ctxMenu])

  // 「添加到其他歌单」弹层：点外部或 Esc 关闭，行为与行内 PlaylistMenu 一致
  useEffect(() => {
    if (!batchPlOpen) return
    const onDown = (e: MouseEvent) => {
      if (!batchPlRef.current?.contains(e.target as Node)) setBatchPlOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setBatchPlOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [batchPlOpen])

  // 批量提示只在内存中显示几秒，不持久化、不进播放器全局 notice
  useEffect(
    () => () => {
      if (noticeTimer.current) clearTimeout(noticeTimer.current)
    },
    [],
  )

  const showNotice = (text: string) => {
    setBatchNotice(text)
    if (noticeTimer.current) clearTimeout(noticeTimer.current)
    noticeTimer.current = setTimeout(() => {
      noticeTimer.current = null
      setBatchNotice('')
    }, 2800)
  }

  const commitCreate = () => {
    if (!creating) return
    const pl = createPlaylist(newName)
    if (pl) setSelectedId(pl.id)
    setCreating(false)
    setNewName('')
  }

  const commitRename = () => {
    if (!renaming) return
    renamePlaylist(renaming.id, renaming.name)
    setRenaming(null)
  }

  const deletePl = async (pid: string) => {
    const p = playlists.find((pl) => pl.id === pid)
    if (!p) return
    const sure = await confirm({
      title: `删除歌单「${p.name}」？`,
      lines: ['歌单里的歌曲不会从「我的收藏」或其他歌单消失。', '删除后无法恢复。'],
      confirmText: '删除',
      danger: true,
    })
    if (!sure) return
    deletePlaylist(pid)
    if (activeId === pid) setSelectedId(FAV_ID)
  }

  // ── 单曲删除：先确认再执行 ──────────────────────────────────────────
  // 「我的收藏」里的垃圾桶与 ♥ 是同一个结果（取消收藏），但前者是显式的
  // 「删除」操作，必须有确认；♥ 保持一键切换，不被打断。
  const deleteOne = async (s: Song) => {
    const isFav = activeId === FAV_ID
    const sure = await confirm({
      title: isFav ? `取消收藏《${s.name}》？` : `从「${activeName}」移除《${s.name}》？`,
      lines: isFav
        ? ['这首歌会从「我的收藏」移除，其他歌单与播放队列不受影响。', '之后可以重新收藏。']
        : ['这首歌只会从当前歌单移除，「我的收藏」与其他歌单不受影响。', '之后可以重新添加。'],
      confirmText: '删除',
      danger: true,
    })
    if (!sure) return
    if (isFav) toggleFavorite(s)
    else if (activePl) removeFromPlaylist(activePl.id, keyOf(s))
  }

  // ── 多选 ──────────────────────────────────────────────────────────
  const enterMulti = () => {
    setMulti(true)
    setSelected(new Set())
    setBatchNotice('')
  }
  const exitMulti = () => {
    setMulti(false)
    setSelected(new Set())
    setBatchPlOpen(false)
  }

  const toggleSelect = (key: string) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  // 列表可能在多选期间被云端同步/别处改动：只认当前列表里仍存在的 key，
  // 否则「已选 N 首」虚高，批量操作也会作用到已不存在的条目。
  const liveKeys = [...selected].filter((k) => list.some((s) => keyOf(s) === k))
  const liveSet = new Set(liveKeys)
  const selectedSongs = () => list.filter((s) => liveSet.has(keyOf(s)))

  const toggleSelectAll = () => {
    setSelected(liveKeys.length === list.length ? new Set() : new Set(list.map((s) => keyOf(s))))
  }

  const batchAddToQueue = () => {
    const songs = selectedSongs()
    if (!songs.length) return
    const added = addManyToQueue(songs)
    showNotice(
      added === songs.length
        ? `已将 ${added} 首添加到播放队列`
        : `已添加 ${added} 首到播放队列，${songs.length - added} 首已在队列中`,
    )
    // 保留勾选：方便接着归类或删掉刚入队的歌
  }

  const batchAddToPlaylist = (pid: string) => {
    const p = playlists.find((pl) => pl.id === pid)
    if (!p) return
    const songs = selectedSongs()
    if (!songs.length) return
    const added = addManyToPlaylist(pid, songs)
    showNotice(
      added === songs.length
        ? `已将 ${added} 首添加到「${p.name}」`
        : `已添加 ${added} 首到「${p.name}」，${songs.length - added} 首已存在`,
    )
    // 弹层保持打开：一次勾选可以连续归类到多张歌单
  }

  const batchDelete = async () => {
    const keys = liveKeys
    if (keys.length === 0) {
      exitMulti()
      return
    }
    const isFav = activeId === FAV_ID
    const sure = await confirm({
      title: isFav
        ? `从「我的收藏」删除 ${keys.length} 首？`
        : `从「${activeName}」删除 ${keys.length} 首？`,
      lines: isFav
        ? ['选中的歌会从「我的收藏」移除，其他歌单与播放队列不受影响。', '之后可以重新收藏。']
        : ['选中的歌只会从当前歌单移除，「我的收藏」与其他歌单不受影响。', '之后可以重新添加。'],
      confirmText: '删除',
      danger: true,
    })
    if (!sure) return
    if (isFav) removeManyFromFavorites(keys)
    else if (activePl) removeManyFromPlaylist(activePl.id, keys)
    showNotice(`已删除 ${keys.length} 首`)
    exitMulti()
  }

  const headerActions =
    list.length === 0 ? undefined : multi ? (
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
          title="添加到播放队列"
          aria-label="添加到播放队列"
          disabled={liveKeys.length === 0}
          onClick={batchAddToQueue}
        >
          <ListPlus size={14} strokeWidth={2} />
        </button>
        <span className="pl-menu" ref={batchPlRef} onClick={(e) => e.stopPropagation()}>
          <button
            type="button"
            className="icon-btn ghost"
            title="添加到其他歌单"
            aria-label="添加到其他歌单"
            aria-expanded={batchPlOpen}
            disabled={liveKeys.length === 0}
            onClick={() => setBatchPlOpen((v) => !v)}
          >
            <FolderPlus size={14} strokeWidth={2} />
          </button>
          {batchPlOpen && (
            <div className="pl-pop glass-float" role="menu">
              {playlists.length === 0 ? (
                <p className="pl-pop-empty">还没有歌单，先在下方「新建歌单」创建</p>
              ) : (
                playlists.map((p) => {
                  const inCount = p.songs.filter((s) => liveSet.has(keyOf(s))).length
                  return (
                    <button
                      key={p.id}
                      type="button"
                      role="menuitem"
                      className={`pl-pop-item${inCount ? ' in' : ''}`}
                      onClick={() => batchAddToPlaylist(p.id)}
                    >
                      <ListMusic size={13} strokeWidth={2} />
                      <span className="truncate">{p.name}</span>
                      <i>{inCount ? `${inCount} 首已加入` : '加入'}</i>
                    </button>
                  )
                })
              )}
            </div>
          )}
        </span>
        <button
          type="button"
          className="icon-btn ghost"
          title="删除选中"
          aria-label="删除选中"
          disabled={liveKeys.length === 0}
          onClick={() => void batchDelete()}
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
        <Button
          variant="primary"
          size="sm"
          icon={<Play size={14} strokeWidth={2} fill="currentColor" />}
          aria-label={`播放当前歌单全部 ${list.length} 首`}
          onClick={() => playList(list)}
        >
          播放全部
        </Button>
        <button
          type="button"
          className="icon-btn ghost"
          title="批量操作"
          aria-label="批量操作，进入多选模式"
          onClick={enterMulti}
        >
          <ListChecks size={14} strokeWidth={2} />
        </button>
      </>
    )

  return (
    <aside className="sidebar">
      <PageHeader
        className={`likes-head${multi ? ' multi' : ''}`}
        icon={
          activeId === FAV_ID ? (
            <Heart size={18} strokeWidth={2} />
          ) : (
            <ListMusic size={18} strokeWidth={2} />
          )
        }
        title={activeName}
        meta={
          <span className="sidebar-count">
            {multi ? `${liveKeys.length}/${list.length}` : `${list.length} 首`}
          </span>
        }
        actions={headerActions}
      />

      {batchNotice && (
        <Notice tone="success" className="likes-batch-notice">
          {batchNotice}
        </Notice>
      )}

      <div className="pl-chips">
        <button
          type="button"
          className={`pl-chip${activeId === FAV_ID ? ' on' : ''}`}
          onClick={() => setSelectedId(FAV_ID)}
        >
          <Heart size={12} strokeWidth={2} />
          <span>我的收藏</span>
          <i>{favorites.length}</i>
        </button>

        {playlists.map((p) =>
          renaming?.id === p.id ? (
            <input
              key={p.id}
              className="pl-chip-input"
              autoFocus
              value={renaming.name}
              placeholder="歌单名称，回车确认"
              maxLength={20}
              onChange={(e) => setRenaming({ id: p.id, name: e.target.value })}
              onBlur={commitRename}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commitRename()
                else if (e.key === 'Escape') setRenaming(null)
              }}
            />
          ) : (
            <button
              key={p.id}
              type="button"
              className={`pl-chip${activeId === p.id ? ' on' : ''}`}
              onClick={() => setSelectedId(p.id)}
              onContextMenu={(e) => {
                e.preventDefault()
                // 右键菜单固定定位于视口，贴近右/下边缘时收进来避免被裁剪
                setCtxMenu({
                  pid: p.id,
                  x: Math.min(e.clientX, window.innerWidth - 210),
                  y: Math.min(e.clientY, window.innerHeight - 110),
                })
              }}
              onKeyDown={(e) => {
                // 键盘入口：菜单键 或 Shift+F10，等价于右键
                if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
                  e.preventDefault()
                  const r = e.currentTarget.getBoundingClientRect()
                  setCtxMenu({
                    pid: p.id,
                    x: Math.min(r.left, window.innerWidth - 210),
                    y: Math.min(r.bottom + 4, window.innerHeight - 110),
                  })
                }
              }}
            >
              <ListMusic size={12} strokeWidth={2} />
              <span className="truncate">{p.name}</span>
              <i>{p.songs.length}</i>
            </button>
          ),
        )}

        {creating ? (
          <input
            className="pl-chip-input"
            autoFocus
            value={newName}
            placeholder="歌单名称，回车确认"
            maxLength={20}
            onChange={(e) => setNewName(e.target.value)}
            onBlur={commitCreate}
            onKeyDown={(e) => {
              if (e.key === 'Enter') commitCreate()
              else if (e.key === 'Escape') {
                setCreating(false)
                setNewName('')
              }
            }}
          />
        ) : (
          <button
            type="button"
            className="pl-chip add"
            onClick={() => {
              setCreating(true)
              setNewName('')
            }}
          >
            <Plus size={12} strokeWidth={2} />
            <span>新建歌单</span>
          </button>
        )}
      </div>

      <div className="sidebar-list">
        {list.length === 0 ? (
          // 空态给可点的下一步：原文案只是「去搜索页…」的纯文本，得让用户自己
          // 回顶部找图标（体验审查 U2-5）。
          <EmptyState
            icon={
              activeId === FAV_ID ? (
                <Heart size={22} strokeWidth={2} />
              ) : (
                <ListMusic size={22} strokeWidth={2} />
              )
            }
            title={activeId === FAV_ID ? '还没有收藏的歌曲' : '歌单还是空的'}
            desc={
              activeId === FAV_ID
                ? '在歌曲行点收藏，或在播放页点喜欢，都会收进这里'
                : '用「添加到歌单」把歌收进来'
            }
            action={
              <Button size="sm" variant="secondary" onClick={onOpenSearch}>
                去搜索页找歌
              </Button>
            }
          />
        ) : (
          list.map((s, i) => {
            const k = keyOf(s)
            const active = currentSong ? sameSong(currentSong, s) : false
            const liked = favorites.some((f) => keyOf(f) === k)
            const checked = liveSet.has(k)
            return (
              <div
                key={`${k}-${i}`}
                className={`row${active ? ' on' : ''}${multi ? ' multi' : ''}${multi && checked ? ' sel' : ''}`}
                role="button"
                tabIndex={0}
                onClick={() => {
                  if (multi) {
                    toggleSelect(k)
                    return
                  }
                  loadAndPlay(s, list, true)
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    if (multi) toggleSelect(k)
                    else loadAndPlay(s, list, true)
                  }
                }}
              >
                {multi && (
                  <span className={`row-check${checked ? ' on' : ''}`} aria-hidden="true">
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
                {!multi && (
                  <span className="search-actions">
                    <button
                      type="button"
                      className={`icon-btn ghost${liked ? ' on' : ''}`}
                      title={liked ? '取消收藏' : '收藏'}
                      aria-label={liked ? '取消收藏' : '收藏'}
                      aria-pressed={liked}
                      onClick={(e) => {
                        e.stopPropagation()
                        toggleFavorite(s)
                      }}
                    >
                      <Heart size={15} strokeWidth={2} fill={liked ? 'currentColor' : 'none'} />
                    </button>
                    <PlaylistMenu song={s} />
                    <button
                      type="button"
                      className="icon-btn ghost"
                      title={activeId === FAV_ID ? '取消收藏' : '从歌单移除'}
                      aria-label={activeId === FAV_ID ? '取消收藏' : '从歌单移除'}
                      onClick={(e) => {
                        e.stopPropagation()
                        void deleteOne(s)
                      }}
                    >
                      <Trash2 size={14} strokeWidth={2} />
                    </button>
                  </span>
                )}
              </div>
            )
          })
        )}
      </div>

      {ctxMenu && (
        <div
          className="pl-pop glass-float fixed"
          role="menu"
          ref={ctxRef}
          style={{ left: ctxMenu.x, top: ctxMenu.y }}
        >
          <button
            type="button"
            role="menuitem"
            className="pl-pop-item"
            onClick={() => {
              const p = playlists.find((pl) => pl.id === ctxMenu.pid)
              if (p) setRenaming({ id: p.id, name: p.name })
              setCtxMenu(null)
            }}
          >
            <Pencil size={13} strokeWidth={2} />
            <span>重命名</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="pl-pop-item"
            onClick={() => {
              void deletePl(ctxMenu.pid)
              setCtxMenu(null)
            }}
          >
            <Trash2 size={13} strokeWidth={2} />
            <span>删除歌单</span>
          </button>
        </div>
      )}

      {dialog}
    </aside>
  )
}
