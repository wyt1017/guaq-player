import { useEffect, useMemo, useRef } from 'react'
import { keyOf, usePlayer, usePosition } from '../hooks/usePlayer'
import { useLyricPrefs } from '../hooks/useLyricPrefs'
import { coverUrl } from '../lib/mediaUrl'

/**
 * 任务栏快捷播控桥（无 UI 输出）。
 *
 * 小窗（electron/miniTaskbar.ts + miniWidgetHtml.ts）只是一块「不会抢焦点的遥控屏」：
 * 播放真身仍在主窗渲染层，所以主窗最小化 / 收进托盘时播控依旧可用。
 *
 * 按汽水音乐的数据口径分三条通道下发，而不是把「当前这句歌词」算好了推过去：
 *   1. 元信息（歌名/歌手/封面/播放态/收藏态）——低频，变了才发；
 *   2. **整份歌词行**（切歌或歌词就绪时一次）——小窗自己按时钟选行；
 *   3. **播放时钟锚点**（进度 + 播放态 + loading + 歌词偏移）——小窗按 Date.now() 插值。
 *
 * 为什么改成推「行数组 + 时钟」而不是推歌词字符串：
 * 汽水的 useInterpolatedProgressSeconds 在渲染端做 rAF 插值，横向滚动才能逐帧平滑；
 * 旧实现每 250ms 推一次文本，小窗只能整句跳变、无法按播放进度做 lerp 滚动。
 * 时钟锚点仍受 250ms tick 驱动（去重后实际约每秒一条），插值在小窗本地完成。
 *
 * loading 期间必须冻结插值：汽水 progress.ts 里 isPlaying && !isLoading 才累加 delta，
 * 否则取源/缓冲的几百毫秒里歌词会先跑出去，出声时又要往回跳。
 */
export default function MiniTaskbarBridge() {
  const {
    currentSong,
    playing,
    lyrics,
    favorites,
    loadingUrlId,
    toggle,
    next,
    prev,
    toggleFavorite,
  } = usePlayer()
  const position = usePosition()
  const { lyricPrefs } = useLyricPrefs()

  const title = currentSong?.name ?? ''
  const artist = currentSong?.artists ?? ''
  const cover = currentSong?.cover ? coverUrl(currentSong.cover) : ''
  const liked = currentSong ? favorites.some((f) => keyOf(f) === keyOf(currentSong)) : false
  // 只有「当前这首正在取源」才算 loading；队列里别的歌在取源不该冻住这首歌的歌词
  const loading = currentSong != null && loadingUrlId === currentSong.id

  const lastMeta = useRef('')
  useEffect(() => {
    if (!window.guaq?.mini) return
    const key = `${title}\u0000${artist}\u0000${cover}\u0000${playing ? 1 : 0}\u0000${liked ? 1 : 0}`
    if (key === lastMeta.current) return
    lastMeta.current = key
    window.guaq.mini.update({ title, artist, cover, playing, liked })
  }, [title, artist, cover, playing, liked])

  // 歌词行只在「曲目 + 歌词内容」变化时下发。行级 LRC：本项目不引入逐字数据
  // （见 src/hooks/player/lyric.ts 的口径说明），小窗按整行点亮 + 横向滚动呈现。
  const lines = useMemo(
    () => lyrics.map((l) => ({ time: l.time, text: l.text })).filter((l) => l.text),
    [lyrics],
  )
  const lastLyrics = useRef('')
  useEffect(() => {
    if (!window.guaq?.mini?.setLyrics) return
    const key = `${currentSong?.id ?? ''}\u0000${currentSong?.source ?? ''}\u0000${lines.length}\u0000${lines[0]?.time ?? ''}\u0000${lines[lines.length - 1]?.time ?? ''}`
    if (key === lastLyrics.current) return
    lastLyrics.current = key
    window.guaq.mini.setLyrics({ lines })
  }, [lines, currentSong])

  // 时钟锚点：偏移在这里就地加掉，小窗只用 position + delta，不重复算 offset
  const lastClock = useRef('')
  useEffect(() => {
    if (!window.guaq?.mini?.setClock) return
    const adjusted = position + lyricPrefs.offset
    const key = `${adjusted.toFixed(2)}\u0000${playing ? 1 : 0}\u0000${loading ? 1 : 0}`
    if (key === lastClock.current) return
    lastClock.current = key
    window.guaq.mini.setClock({ position: adjusted, playing, loading, offset: 0 })
  }, [position, playing, loading, lyricPrefs.offset])

  useEffect(() => {
    if (!window.guaq?.mini?.onCommand) return
    const off = window.guaq.mini.onCommand((cmd) => {
      if (cmd === 'prev') prev()
      else if (cmd === 'next') next()
      else if (cmd === 'toggle') toggle()
      else if (cmd === 'like' && currentSong) toggleFavorite(currentSong)
    })
    return off
  }, [prev, next, toggle, currentSong, toggleFavorite])

  return null
}
