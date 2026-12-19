import { useEffect, useRef, useState } from 'react'
import { ListMusic, ListPlus } from 'lucide-react'
import { keyOf, usePlayer } from '../hooks/usePlayer'
import type { Song } from '../hooks/usePlayer'
import IconButton from './ui/IconButton'

/**
 * 「添加到歌单」按钮 + 弹出菜单：列出所有自建歌单，
 * 点击在「加入 / 移出」之间切换。菜单保持常开便于连续归类到多张歌单，
 * 点击外部关闭。靠近视口下沿时自动向上弹出，避免被列表滚动容器裁剪。
 */
export default function PlaylistMenu({ song }: { song: Song }) {
  const { playlists, addToPlaylist, removeFromPlaylist } = usePlayer()
  const [open, setOpen] = useState(false)
  const [up, setUp] = useState(false)
  const rootRef = useRef<HTMLSpanElement>(null)

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    return () => window.removeEventListener('mousedown', onDown)
  }, [open])

  const toggle = () => {
    if (!open) {
      const rect = rootRef.current?.getBoundingClientRect()
      setUp(!!rect && rect.bottom > window.innerHeight * 0.62)
    }
    setOpen((v) => !v)
  }

  return (
    <span
      className="pl-menu"
      ref={rootRef}
      // 行点击是「播放」：菜单内的点击一律拦截冒泡，不触发切歌
      onClick={(e) => e.stopPropagation()}
    >
      <IconButton
        label="添加到歌单"
        title="添加到歌单"
        size="sm"
        className="row-act"
        aria-expanded={open}
        onClick={toggle}
      >
        <ListPlus size={15} strokeWidth={2} />
      </IconButton>
      {open && (
        <div className={`pl-pop glass-float${up ? ' up' : ''}`} role="menu">
          {playlists.length === 0 ? (
            <p className="pl-pop-empty">还没有歌单，去收藏页新建</p>
          ) : (
            playlists.map((p) => {
              const inPl = p.songs.some((s) => keyOf(s) === keyOf(song))
              return (
                <button
                  key={p.id}
                  type="button"
                  role="menuitem"
                  className={`pl-pop-item${inPl ? ' in' : ''}`}
                  onClick={() =>
                    inPl ? removeFromPlaylist(p.id, keyOf(song)) : addToPlaylist(p.id, song)
                  }
                >
                  <ListMusic size={13} strokeWidth={2} />
                  <span className="truncate">{p.name}</span>
                  <i>{inPl ? '移出' : '加入'}</i>
                </button>
              )
            })
          )}
        </div>
      )}
    </span>
  )
}
