import { useEffect, useRef, useState } from 'react'
import { Heart, ListMusic, Pencil, Play, Plus, Trash2 } from 'lucide-react'
import { formatTime, keyOf, sameSong, usePlayer } from '../hooks/usePlayer'
import type { Song } from '../hooks/usePlayer'
import { coverUrl } from '../lib/mediaUrl'
import PlaylistMenu from './PlaylistMenu'
import { useConfirm } from '../hooks/useConfirm'
import PageHeader from './ui/PageHeader'
import Button from './ui/Button'
import EmptyState from './ui/EmptyState'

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

  // 歌单可能在页面打开期间被云端同步/别处删掉：此时 selectedId 会变成幽灵 id。
  // 用派生值兜底回「我的收藏」，而不是把用户留在一个不存在的歌单上
  // （标题回退成「我的收藏」、列表却为空，是最难解释的那种错位）。
  const activePl = playlists.find((p) => p.id === selectedId) ?? null
  const activeId = selectedId === FAV_ID || activePl ? selectedId : FAV_ID

  // 记住当前歌单，供下次挂载时恢复
  useEffect(() => {
    lastActivePlaylistId = activeId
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

  const list: Song[] = activeId === FAV_ID ? favorites : (activePl?.songs ?? [])
  const activeName = activeId === FAV_ID ? '我的收藏' : (activePl?.name ?? '我的收藏')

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

  return (
    <aside className="sidebar">
      <PageHeader
        className="likes-head"
        icon={
          activeId === FAV_ID ? (
            <Heart size={18} strokeWidth={2} />
          ) : (
            <ListMusic size={18} strokeWidth={2} />
          )
        }
        title={activeName}
        meta={<span className="sidebar-count">{list.length} 首</span>}
        actions={
          list.length > 0 ? (
            <Button
              variant="primary"
              size="sm"
              icon={<Play size={14} strokeWidth={2} fill="currentColor" />}
              aria-label={`播放当前歌单全部 ${list.length} 首`}
              onClick={() => playList(list)}
            >
              播放全部
            </Button>
          ) : undefined
        }
      />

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
            const active = currentSong ? sameSong(currentSong, s) : false
            const liked = favorites.some((f) => keyOf(f) === keyOf(s))
            return (
              <div
                key={`${s.id}-${i}`}
                className={`row${active ? ' on' : ''}`}
                role="button"
                tabIndex={0}
                onClick={() => loadAndPlay(s, undefined, true)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    loadAndPlay(s, undefined, true)
                  }
                }}
              >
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
                      if (activeId === FAV_ID) toggleFavorite(s)
                      else if (activePl) removeFromPlaylist(activePl.id, keyOf(s))
                    }}
                  >
                    <Trash2 size={14} strokeWidth={2} />
                  </button>
                </span>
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
