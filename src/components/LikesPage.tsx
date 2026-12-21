import { useEffect, useRef, useState } from 'react'
import {
  ArrowLeft,
  Check,
  FolderPlus,
  Heart,
  ListChecks,
  ListMusic,
  ListPlus,
  MoreHorizontal,
  Pencil,
  Play,
  Plus,
  SkipForward,
  Trash2,
  X,
} from 'lucide-react'
import { formatTime, keyOf, sameSong, usePlayer } from '../hooks/usePlayer'
import type { Song } from '../hooks/usePlayer'
import PlaylistMenu from './PlaylistMenu'
import { useConfirm } from '../hooks/useConfirm'
import { useScrollMask } from '../hooks/useScrollMask'
import PageHeader from './ui/PageHeader'
import Button from './ui/Button'
import EmptyState from './ui/EmptyState'
import Notice from './ui/Notice'
import IconButton from './ui/IconButton'
import Card from './ui/Card'
import Segmented from './ui/Segmented'
import UISongRow from './ui/SongRow'

/** 「我的收藏」的虚拟 id：收藏列表(favorites)即默认歌单 */
const FAV_ID = '__fav'
type LikesTab = 'songs' | 'playlists'

/**
 * 上次离开收藏页时正在看的歌单（进程内记忆）。
 * 只是去队列确认一下正在放什么，切回来时仍停在原来的歌单。
 */
let lastActivePlaylistId: string | null = null

/** 歌单卡片/右键菜单的定位状态（fixed 定位，坐标已收进视口内） */
interface CtxMenu {
  pid: string
  x: number
  y: number
}

/**
 * 我的收藏页：歌曲 / 歌单 分段。
 *
 *  - 歌曲：我的收藏列表（空态带图标与引导）；歌曲行保留 ♥ 一键收藏/取消收藏、
 *    添加到歌单、下一首播放；「我的收藏」列表不放垃圾桶（♥ 即取消收藏），
 *    自建歌单详情保留垃圾桶（从歌单移除需确认）；多选仍支持批量入队/归类/删除；
 *  - 歌单：自建歌单卡片网格 + 新建歌单；点击卡片进入歌单曲目（返回按钮回网格），
 *    卡片支持右键/「更多」重命名与删除（删除歌单先确认，不影响「我的收藏」）。
 */
export default function LikesPage({ onOpenSearch }: { onOpenSearch: () => void }) {
  const {
    favorites,
    playlists,
    currentSong,
    loadAndPlay,
    playList,
    playNext,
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

  // 初始状态恢复上次所在歌单：自建歌单 → 歌单分段详情；我的收藏 → 歌曲分段
  const [tab, setTab] = useState<LikesTab>(() => {
    const prev = lastActivePlaylistId
    return prev && prev !== FAV_ID && playlists.some((p) => p.id === prev) ? 'playlists' : 'songs'
  })
  const [selectedId, setSelectedId] = useState<string>(() => {
    const prev = lastActivePlaylistId
    if (!prev) return FAV_ID
    if (prev === FAV_ID) return FAV_ID
    return playlists.some((p) => p.id === prev) ? prev : FAV_ID
  })
  const [creating, setCreating] = useState(false)
  const [newName, setNewName] = useState('')
  // 右键菜单与重命名（重命名在原位替换为输入框）
  const [ctxMenu, setCtxMenu] = useState<CtxMenu | null>(null)
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null)
  const ctxRef = useRef<HTMLDivElement>(null)
  const { confirm, dialog } = useConfirm()

  // 批量操作状态（多选勾选框 + 行选中态）
  const [multi, setMulti] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [batchPlOpen, setBatchPlOpen] = useState(false)
  const batchPlRef = useRef<HTMLSpanElement>(null)
  const [batchNotice, setBatchNotice] = useState('')
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  // 歌单可能在页面打开期间被云端同步/别处删掉：selectedId 变成幽灵 id 时回落，
  // 而不是把用户留在一个不存在的歌单上。
  const detailPl = tab === 'playlists' ? (playlists.find((p) => p.id === selectedId) ?? null) : null
  const viewingDetail = tab === 'playlists' && detailPl !== null
  const activeId = tab === 'songs' ? FAV_ID : (detailPl?.id ?? FAV_ID)
  const activePl = viewingDetail ? detailPl : null
  const list: Song[] = tab === 'songs' ? favorites : (detailPl?.songs ?? [])
  const activeName = tab === 'songs' ? '我的收藏' : (detailPl?.name ?? '我的收藏')
  const isFavList = tab === 'songs'

  // 记住当前歌单/分段，供下次挂载时恢复
  useEffect(() => {
    lastActivePlaylistId = activeId
  }, [activeId])

  // 切换分段或歌单时清空勾选/弹层：避免跨歌单误操作
  const prevActiveRef = useRef(`${tab}:${activeId}`)
  useEffect(() => {
    const sig = `${tab}:${activeId}`
    if (prevActiveRef.current === sig) return
    prevActiveRef.current = sig
    setMulti(false)
    setSelected(new Set())
    setBatchPlOpen(false)
    setBatchNotice('')
  }, [tab, activeId])

  // 右键菜单：点外部或按 Esc 关闭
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

  // 「添加到其他歌单」弹层：点外部或 Esc 关闭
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

  const switchTab = (next: LikesTab) => {
    setTab(next)
    setSelectedId(FAV_ID)
    setCtxMenu(null)
    setCreating(false)
    setNewName('')
    setRenaming(null)
  }

  const openCtxMenu = (pid: string, x: number, y: number) => {
    setCtxMenu({
      pid,
      x: Math.min(x, window.innerWidth - 210),
      y: Math.min(y, window.innerHeight - 110),
    })
  }

  const commitCreate = () => {
    if (!creating) return
    const pl = createPlaylist(newName)
    setCreating(false)
    setNewName('')
    if (pl) {
      setTab('playlists')
      setSelectedId(pl.id)
    }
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
    if (activeId === pid || selectedId === pid) setSelectedId(FAV_ID)
  }

  // ── 歌单内单曲移除：先确认再执行 ──────────────────────────────────
  // 「我的收藏」列表只保留 ♥ 一键取消收藏，不再放垃圾桶（两者结果相同）；
  // 自建歌单详情里的垃圾桶是显式的「从歌单移除」，必须先确认。
  const removeOneFromPlaylist = async (s: Song) => {
    if (!activePl) return
    const sure = await confirm({
      title: `从「${activeName}」移除《${s.name}》？`,
      lines: ['这首歌只会从当前歌单移除，「我的收藏」与其他歌单不受影响。', '之后可以重新添加。'],
      confirmText: '删除',
      danger: true,
    })
    if (!sure) return
    removeFromPlaylist(activePl.id, keyOf(s))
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

  // 列表可能在多选期间被云端同步/别处改动：只认当前列表里仍存在的 key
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
  }

  const batchDelete = async () => {
    const keys = liveKeys
    if (keys.length === 0) {
      exitMulti()
      return
    }
    const sure = await confirm({
      title: isFavList
        ? `从「我的收藏」删除 ${keys.length} 首？`
        : `从「${activeName}」删除 ${keys.length} 首？`,
      lines: isFavList
        ? ['选中的歌会从「我的收藏」移除，其他歌单与播放队列不受影响。', '之后可以重新收藏。']
        : ['选中的歌只会从当前歌单移除，「我的收藏」与其他歌单不受影响。', '之后可以重新添加。'],
      confirmText: '删除',
      danger: true,
    })
    if (!sure) return
    if (isFavList) removeManyFromFavorites(keys)
    else if (activePl) removeManyFromPlaylist(activePl.id, keys)
    showNotice(`已删除 ${keys.length} 首`)
    exitMulti()
  }

  const songActions =
    list.length === 0 ? undefined : multi ? (
      <>
        <IconButton label="全选" title="全选" onClick={toggleSelectAll}>
          <Check size={15} strokeWidth={2} />
        </IconButton>
        <IconButton
          label="添加到播放队列"
          title="添加到播放队列"
          disabled={liveKeys.length === 0}
          onClick={batchAddToQueue}
        >
          <ListPlus size={15} strokeWidth={2} />
        </IconButton>
        <span className="pl-menu" ref={batchPlRef} onClick={(e) => e.stopPropagation()}>
          <IconButton
            label="添加到其他歌单"
            title="添加到其他歌单"
            aria-expanded={batchPlOpen}
            disabled={liveKeys.length === 0}
            onClick={() => setBatchPlOpen((v) => !v)}
          >
            <FolderPlus size={15} strokeWidth={2} />
          </IconButton>
          {batchPlOpen && (
            <Card className="pl-pop glass-float" role="menu">
              {playlists.length === 0 ? (
                <p className="pl-pop-empty">还没有歌单，先在「歌单」分段新建一个</p>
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
            </Card>
          )}
        </span>
        <IconButton
          label="删除选中"
          title="删除选中"
          disabled={liveKeys.length === 0}
          onClick={() => void batchDelete()}
        >
          <Trash2 size={15} strokeWidth={2} />
        </IconButton>
        <IconButton label="退出多选" title="退出多选" onClick={exitMulti}>
          <X size={15} strokeWidth={2} />
        </IconButton>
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
        <IconButton label="批量操作，进入多选模式" title="批量操作" onClick={enterMulti}>
          <ListChecks size={15} strokeWidth={2} />
        </IconButton>
      </>
    )

  const tabsNode = (
    <Segmented<LikesTab>
      ariaLabel="收藏分类"
      value={tab}
      onChange={switchTab}
      options={[
        { value: 'songs', label: '歌曲' },
        { value: 'playlists', label: '歌单' },
      ]}
    />
  )

  const headerTitle = viewingDetail ? activeName : '我的收藏'
  const headerEyebrow = viewingDetail ? 'PLAYLIST' : 'LIBRARY'
  const headerSubtitle = viewingDetail
    ? `自建歌单 · ${list.length} 首 · 可继续添加、排序或移除歌曲`
    : tab === 'songs'
      ? '收藏的歌曲与自建歌单，都会同步到云端'
      : '把喜欢的歌归类到一起；右键或点「更多」可重命名、删除歌单'
  const headerMeta = viewingDetail && multi ? `已选 ${liveKeys.length} / ${list.length}` : undefined

  const headerActions = (
    <>
      {tabsNode}
      {!viewingDetail && tab === 'playlists' ? (
        <Button
          variant="secondary"
          size="sm"
          icon={<Plus size={14} strokeWidth={2} />}
          disabled={creating}
          onClick={() => {
            setCreating(true)
            setNewName('')
          }}
        >
          新建歌单
        </Button>
      ) : (
        songActions
      )}
    </>
  )

  const { ref: listRef, isScroll } = useScrollMask<HTMLDivElement>(
    `${tab}|${activeId}|${list.length}|${multi}|${batchNotice ? 1 : 0}`,
  )
  const { ref: gridRef, isScroll: gridScroll } = useScrollMask<HTMLDivElement>(
    `${tab}|${viewingDetail ? 1 : 0}|${playlists.length}|${creating ? 1 : 0}|${renaming?.id ?? ''}`,
  )

  return (
    <section className="view-page likes-view" aria-label="我的收藏">
      <PageHeader
        eyebrow={headerEyebrow}
        title={headerTitle}
        subtitle={headerSubtitle}
        meta={headerMeta}
        back={
          viewingDetail ? (
            <IconButton
              label="返回歌单列表"
              title="返回歌单列表"
              className="page-back"
              onClick={() => setSelectedId(FAV_ID)}
            >
              <ArrowLeft size={17} strokeWidth={2} />
            </IconButton>
          ) : undefined
        }
        actions={headerActions}
      />

      {batchNotice && (
        <Notice tone="success" className="likes-batch-notice">
          {batchNotice}
        </Notice>
      )}

      {viewingDetail || tab === 'songs' ? (
        <>
          <div className="section-label">
            <span>{tab === 'songs' ? '我喜欢的音乐' : activeName}</span>
            <small>{multi ? `${liveKeys.length}/${list.length}` : `${list.length} 首`}</small>
          </div>

          <div className={`song-list likes-list${isScroll ? ' is-scroll' : ''}`} ref={listRef}>
            {list.length === 0 ? (
              <EmptyState
                icon={
                  isFavList ? (
                    <Heart size={34} strokeWidth={1.7} />
                  ) : (
                    <ListMusic size={34} strokeWidth={1.7} />
                  )
                }
                title={isFavList ? '还没有收藏的歌曲' : '歌单还是空的'}
                desc={
                  isFavList
                    ? '在任意歌曲行点亮 ♥，或在播放条点收藏，歌就会出现在这里'
                    : '用歌曲行的「添加到歌单」，或在下方歌单页里把歌曲收进来'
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
                  <UISongRow
                    key={`${k}-${i}`}
                    className="likes-row"
                    role="button"
                    tabIndex={0}
                    index={i + 1}
                    playing={active}
                    selected={multi && checked}
                    leading={
                      multi ? (
                        <span className={`ui-row-check${checked ? ' on' : ''}`} aria-hidden="true">
                          {checked && <Check size={12} strokeWidth={3} />}
                        </span>
                      ) : undefined
                    }
                    title={s.name}
                    subtitle={s.artists}
                    cover={s.cover}
                    trailing={s.duration ? formatTime(s.duration) : '—'}
                    actions={
                      !multi ? (
                        <>
                          <IconButton
                            label={liked ? '取消收藏' : '收藏'}
                            title={liked ? '取消收藏' : '收藏'}
                            size="sm"
                            active={liked}
                            className="row-act"
                            onClick={() => toggleFavorite(s)}
                          >
                            <Heart
                              size={15}
                              strokeWidth={2}
                              fill={liked ? 'currentColor' : 'none'}
                            />
                          </IconButton>
                          <PlaylistMenu song={s} />
                          <IconButton
                            label="下一首播放"
                            title="下一首播放"
                            size="sm"
                            className="row-act"
                            onClick={() => playNext(s)}
                          >
                            <SkipForward size={15} strokeWidth={2} />
                          </IconButton>
                          {!isFavList && (
                            <IconButton
                              label="从歌单移除"
                              title="从歌单移除"
                              size="sm"
                              className="row-act"
                              onClick={() => void removeOneFromPlaylist(s)}
                            >
                              <Trash2 size={14} strokeWidth={2} />
                            </IconButton>
                          )}
                        </>
                      ) : undefined
                    }
                    onClick={() => {
                      if (multi) toggleSelect(k)
                      else loadAndPlay(s, list, true)
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        if (multi) toggleSelect(k)
                        else loadAndPlay(s, list, true)
                      }
                    }}
                  />
                )
              })
            )}
          </div>
        </>
      ) : (
        <>
          <div className="section-label">
            <span>我的歌单</span>
            <small>{playlists.length} 个歌单</small>
          </div>

          <div className={`pl-grid-scroll${gridScroll ? ' is-scroll' : ''}`} ref={gridRef}>
            <div className="pl-grid">
              {playlists.map((p, i) => (
                <div
                  key={p.id}
                  className={`pl-card${renaming?.id === p.id ? ' is-renaming' : ''}`}
                  onContextMenu={(e) => {
                    e.preventDefault()
                    openCtxMenu(p.id, e.clientX, e.clientY)
                  }}
                >
                  {renaming?.id === p.id ? (
                    <input
                      className="pl-rename-input"
                      autoFocus
                      value={renaming.name}
                      placeholder="歌单名称，回车确认"
                      maxLength={20}
                      aria-label="重命名歌单"
                      onChange={(e) => setRenaming({ id: p.id, name: e.target.value })}
                      onBlur={commitRename}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') commitRename()
                        else if (e.key === 'Escape') setRenaming(null)
                      }}
                    />
                  ) : (
                    <>
                      <button
                        type="button"
                        className="pl-card-main"
                        onClick={() => {
                          setSelectedId(p.id)
                          setMulti(false)
                          setSelected(new Set())
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
                            e.preventDefault()
                            const r = e.currentTarget.getBoundingClientRect()
                            openCtxMenu(p.id, r.left, r.bottom + 4)
                          }
                        }}
                      >
                        <span className={`pl-cover tone-${i % 3}`} aria-hidden="true">
                          <ListMusic size={22} strokeWidth={1.9} />
                        </span>
                        <span className="pl-meta">
                          <span className="pl-name">{p.name}</span>
                          <span className="pl-count">{p.songs.length} 首 · 私人歌单</span>
                        </span>
                      </button>
                      <IconButton
                        label={`歌单「${p.name}」更多操作`}
                        title="重命名 / 删除歌单"
                        size="sm"
                        className="pl-more"
                        onClick={(e) => {
                          const r = e.currentTarget.getBoundingClientRect()
                          openCtxMenu(p.id, r.left, r.bottom + 4)
                        }}
                      >
                        <MoreHorizontal size={16} strokeWidth={2} />
                      </IconButton>
                    </>
                  )}
                </div>
              ))}

              <div className={`pl-card pl-add-card${creating ? ' is-renaming' : ''}`}>
                {creating ? (
                  <input
                    className="pl-rename-input"
                    autoFocus
                    value={newName}
                    placeholder="歌单名称，回车确认"
                    maxLength={20}
                    aria-label="新歌单名称"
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
                    className="pl-card-main"
                    onClick={() => {
                      setCreating(true)
                      setNewName('')
                    }}
                  >
                    <span className="pl-cover pl-add" aria-hidden="true">
                      <Plus size={22} strokeWidth={1.9} />
                    </span>
                    <span className="pl-meta">
                      <span className="pl-name">新建歌单</span>
                      <span className="pl-count">把喜欢的歌归类到一起</span>
                    </span>
                  </button>
                )}
              </div>
            </div>

            {playlists.length === 0 && !creating && (
              <EmptyState
                icon={<ListMusic size={32} strokeWidth={1.7} />}
                title="还没有自建歌单"
                desc="点上方「新建歌单」，之后就能在任意歌曲行用「添加到歌单」归类"
                action={
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => {
                      setCreating(true)
                      setNewName('')
                    }}
                  >
                    新建歌单
                  </Button>
                }
              />
            )}
          </div>
        </>
      )}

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
    </section>
  )
}
