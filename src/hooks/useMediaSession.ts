import { useEffect } from 'react'
import type { Song } from './usePlayer'
import { sizedCoverUrl } from '../lib/mediaUrl'

interface Options {
  currentSong: Song | null
  playing: boolean
  play: () => void
  pause: () => void
  prev: () => void
  next: () => void
}

/**
 * Chromium 对 `MediaMetadata.artwork[].src` 的 URL 长度有 **2MB 上限**
 * （Blink 的 `url::kMaxURLChars`）。超限时它**不会静默忽略**，而是把整个 URL
 * 原样打进 console：
 *
 *   `MediaImage src exceeds maximum URL length: data:image/jpg;base64,<几 MB>`
 *
 * 这条消息会被主进程 `console-message` 转发到终端、又被 dev 启动器写进日志文件，
 * 实测单条 7.7MB、28 条就把 `logs/dev-desktop.log` 撑到 **91MB**，终端表现为刷屏。
 *
 * 关键教训：**这张图无论如何都得小于上限**，否则既显示不出来（artwork 被丢弃）、
 * 又白刷一遍日志。1.5MB 是留足余量的阈值：按 base64 膨胀 4/3 反推，
 * 对应原始图约 1.1MB，而 500px 的网易云封面只有 ~590KB（data URL ~790KB），
 * 正常情况远在阈值内；只有图床异常给出超大图时才会触发兜底放弃。
 */
const MAX_ARTWORK_URL_CHARS = 1_500_000

/**
 * Media Session（重构 P3 步骤 6 从 App 迁出）：
 * 把封面/歌名/播放态交给系统媒体控制，并接管系统侧 play/pause/上一曲/下一曲。
 *
 * 桌面端封面走 guaq-media://proxy 自定义协议，但 Media Session 的 artwork 只接受
 * http/https/data/blob，不认自定义协议，故经主进程拉取二进制转成 data URL。
 */
export function useMediaSession({ currentSong, playing, play, pause, prev, next }: Options) {
  // ── 元数据（含封面）：只在**换歌**时重建 ──
  //
  // 旧实现把 `playing` 也放进依赖数组，于是**每次暂停/播放都会重新下载整张封面
  // 并再 base64 一遍**。日志里 28 条超长警告 = 换歌次数 + 播放/暂停次数之和，
  // 这正是被刷爆的直接原因。播放态已拆到下面单独的 effect。
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return
    const guaq = typeof window !== 'undefined' ? window.guaq : undefined
    let alive = true

    const applyMetadata = (art: string) => {
      if (!alive) return
      navigator.mediaSession.metadata = new MediaMetadata({
        title: currentSong?.name ?? 'GUAQ',
        artist: currentSong?.artists ?? '',
        album: 'GUAQ',
        artwork: art ? [{ src: art, sizes: '512x512', type: 'image/jpeg' }] : undefined,
      })
    }

    const raw = currentSong?.cover ?? ''
    if (!raw) {
      applyMetadata('')
      return
    }
    if (!guaq?.isDesktop) {
      // Web 预览：原 URL 本身就是 http(s)，可直接用
      applyMetadata(raw)
      return
    }

    // 桌面端：先清空（避免上一首的封面残留），再异步取图。
    //
    // **必须用 sizedCoverUrl 而不是 currentSong.cover**：后者是图床原图直链，
    // 实测可达 5~8MB，base64 后必然越过 2MB 上限 —— 封面显示不出来还刷屏。
    // 这正是本次「终端超长乱码」的根因。
    applyMetadata('')
    guaq
      .fetchMedia(sizedCoverUrl(raw))
      .then((p: { ok: boolean; mime: string; body: Uint8Array }) => {
        if (!alive || !p.ok || p.body.length === 0) return
        // body 已是 Uint8Array（media:fetch 走结构化克隆），直接复用；
        // 这里 new Uint8Array(p.body) 会把几 MB 的封面整份再拷一次，纯浪费
        const bytes = p.body instanceof Uint8Array ? p.body : new Uint8Array(p.body)
        let bin = ''
        for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
        const dataUrl = `data:${p.mime || 'image/jpeg'};base64,${btoa(bin)}`
        // 兜底：图床异常给出超大图时，宁可不要封面也不制造超长 URL
        if (dataUrl.length > MAX_ARTWORK_URL_CHARS) return
        applyMetadata(dataUrl)
      })
      .catch(() => {
        /* 取封面失败则保持无封面，不阻塞媒体控制 */
      })

    return () => {
      alive = false
    }
  }, [currentSong])

  // ── 播放态：单独一个 effect，只改 playbackState ──
  // 与元数据解耦后，暂停/播放不再触发封面下载。
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return
    navigator.mediaSession.playbackState = playing ? 'playing' : 'paused'
  }, [playing])

  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return
    const ms = navigator.mediaSession
    ms.setActionHandler('play', () => play())
    ms.setActionHandler('pause', () => pause())
    ms.setActionHandler('previoustrack', () => prev())
    ms.setActionHandler('nexttrack', () => next())
  }, [play, pause, prev, next])
}
