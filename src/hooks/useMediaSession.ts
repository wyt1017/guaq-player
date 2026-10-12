import { useEffect } from 'react'
import type { Song } from './usePlayer'

interface Options {
  currentSong: Song | null
  playing: boolean
  play: () => void
  pause: () => void
  prev: () => void
  next: () => void
}

/**
 * Media Session（重构 P3 步骤 6 从 App 迁出，纯搬移）：
 * 把封面/歌名/播放态交给系统媒体控制，并接管系统侧 play/pause/上一曲/下一曲。
 *
 * 桌面端封面走 guaq-media://proxy 自定义协议，但 Media Session 的 artwork 只接受
 * http/https/data/blob，不认自定义协议，故经主进程拉取二进制转成 data URL
 * （体积约几百 KB，仅单帧一次，可接受）。
 */
export function useMediaSession({ currentSong, playing, play, pause, prev, next }: Options) {
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return
    const guaq = typeof window !== 'undefined' ? window.guaq : undefined
    let alive = true

    const setMetadata = (art: string) => {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: currentSong?.name ?? 'GUAQ',
        artist: currentSong?.artists ?? '',
        album: 'GUAQ',
        artwork: art ? [{ src: art, sizes: '512x512', type: 'image/jpeg' }] : undefined,
      })
    }

    const raw = currentSong?.cover ?? ''
    if (!raw) {
      setMetadata('')
    } else if (guaq?.isDesktop) {
      setMetadata('')
      guaq
        .fetchMedia(raw)
        .then((p: { ok: boolean; mime: string; body: number[] }) => {
          if (!alive || !p.ok || p.body.length === 0) return
          const bytes = new Uint8Array(p.body)
          let bin = ''
          for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
          setMetadata(`data:${p.mime || 'image/jpeg'};base64,${btoa(bin)}`)
        })
        .catch(() => {
          /* 取封面失败则保持无封面，不阻塞媒体控制 */
        })
    } else {
      // Web 预览：原 URL 本身就是 http(s)，可直接用
      setMetadata(raw)
    }

    navigator.mediaSession.playbackState = playing ? 'playing' : 'paused'
    return () => {
      alive = false
    }
  }, [currentSong, playing])

  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return
    const ms = navigator.mediaSession
    ms.setActionHandler('play', () => play())
    ms.setActionHandler('pause', () => pause())
    ms.setActionHandler('previoustrack', () => prev())
    ms.setActionHandler('nexttrack', () => next())
  }, [play, pause, prev, next])
}
