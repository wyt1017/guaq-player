import { useState } from 'react'
import { coverUrl } from '../lib/mediaUrl'

/**
 * 由歌名/歌手算一个稳定的色相。
 *
 * 用字符串哈希而不是随机数：同一首歌在任何设备、任何一次渲染里都得到同一个颜色，
 * 否则列表每次刷新占位块就换色，看起来像在闪。乘 31 是 Java 系字符串哈希的老配方，
 * 对中文短串分布够均匀。
 */
function hueOf(seed: string): number {
  let h = 7
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) % 360
  return h
}

/** 占位块的两个色标：主色相 + 偏移 46° 的邻近色，得到有方向的渐变而不是死板平涂 */
function fallbackStyle(seed: string): { background: string } {
  const h = hueOf(seed)
  return {
    background: `linear-gradient(140deg, hsl(${h} 58% 52% / 0.9), hsl(${(h + 46) % 360} 55% 32% / 0.95))`,
  }
}

/**
 * 封面缩略图：**永远渲染出东西**。
 *
 * 为什么需要它：统计页是全量历史，`PlayStatsEntry.cover` 是后加的字段，
 * 早期记录没有它，而 `lookup()` 又只能从队列/收藏/歌单里找（那些歌早就不在里面了），
 * 于是整页到处是灰方块——看起来像坏了。这里做两层兜底：
 *
 *  1. 没有 cover → 用「歌名首字 + 哈希色渐变」画一个占位块；
 *  2. 有 cover 但图片加载失败（远端 404 / 代理 413 / 离线）→ `onError` 切到同一占位块。
 *
 * 第 2 层是必要的：`<img>` 加载失败时只会留一个透明空盒，视觉上和「没封面」一样，
 * 但没有任何报错，排查时会被误判成数据缺失。
 */
export default function CoverThumb({
  cover,
  name,
  className = 'row-thumb',
}: {
  cover?: string
  name: string
  /** 外层容器类名：默认 `.row-thumb`（38px），焦点卡传 `.spot-cover`（82px） */
  className?: string
}) {
  const [failed, setFailed] = useState(false)
  const ok = Boolean(cover) && !failed
  // 首字优先取汉字/字母；空名或纯标点时退回音符，避免出现一个空的色块
  const initial = name.trim().replace(/^[^\p{L}\p{N}]+/u, '').charAt(0) || '♪'

  return (
    <span className={className}>
      {ok ? (
        <img src={coverUrl(cover)} alt="" loading="lazy" onError={() => setFailed(true)} />
      ) : (
        <i className="thumb-fallback" style={fallbackStyle(name || initial)} aria-hidden="true">
          {initial}
        </i>
      )}
    </span>
  )
}
