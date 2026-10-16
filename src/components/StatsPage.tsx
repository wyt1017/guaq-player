import { useEffect, useState } from 'react'
import { BarChart3, Clock, Flame, HardDrive, RefreshCw, Trash2 } from 'lucide-react'
import { keyOf, usePlayer } from '../hooks/usePlayer'
import { SOURCE_LIST } from '../hooks/usePlayer'
import type { MusicSource, Song } from '../hooks/usePlayer'
import { fmtDuration, getListeningMap, getStats } from '../lib/playStats'
import type {
  ListeningMap as ListeningMapData,
  PlayStatsEntry,
  StatsSummary,
} from '../lib/playStats'
import { coverUrl } from '../lib/mediaUrl'
import ListeningMap from './ListeningMap'

/** 字节数 → 人类可读（1.0 GB / 234.5 MB / 512 KB） */
function fmtBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 MB'
  const mb = n / (1024 * 1024)
  if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB`
  if (mb >= 1) return `${mb.toFixed(1)} MB`
  return `${Math.max(1, Math.round(n / 1024))} KB`
}

/** 一行歌曲统计 */
function StatsRow({
  entry,
  cover,
  onPlay,
}: {
  entry: PlayStatsEntry
  cover?: string
  onPlay: () => void
}) {
  return (
    <div
      className="row"
      role="button"
      tabIndex={0}
      onClick={onPlay}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onPlay()
        }
      }}
    >
      <span className="row-thumb">
        {cover ? <img src={coverUrl(cover)} alt="" /> : <i className="thumb-empty" />}
      </span>
      <span className="row-main">
        <b className="truncate">{entry.name}</b>
        <em className="truncate">{entry.artist || '未知歌手'}</em>
      </span>
      <span className="stat-value">
        <b>{entry.plays} 次</b>
        <em>{fmtDuration(entry.seconds)}</em>
      </span>
    </div>
  )
}

/**
 * 本地音频缓存卡片：显示占用，并提供「释放缓存」。
 *
 * 只清音频缓存（userData/audio-cache），**不动听歌统计**——统计是另一套 localStorage，
 * 用户点「释放」的预期是腾磁盘，而不是清空收听记录。
 *
 * Web 预览无主进程（window.guaq 为 undefined），此时整卡隐藏：没有本地缓存可谈。
 * 释放跳过在播曲（主进程侧处理），故按钮文案强调「保留正在播放的」。
 */
function CacheCard() {
  // null = 尚未查到（含非桌面环境）；用 undefined 表示「不可用」以区分「确实是 0」
  const [usage, setUsage] = useState<{ bytes: number; count: number } | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [tip, setTip] = useState('')

  useEffect(() => {
    if (!window.guaq?.isDesktop) return
    let alive = true
    void window.guaq
      .cacheUsage()
      .then((u) => {
        if (alive) setUsage(u)
      })
      .catch(() => {
        if (alive) setUsage({ bytes: 0, count: 0 })
      })
    return () => {
      alive = false
    }
  }, [])

  if (!window.guaq?.isDesktop) return null

  const doRelease = async () => {
    setConfirming(false)
    setBusy(true)
    setTip('')
    try {
      const r = await window.guaq!.cacheRelease()
      setUsage(r.usage)
      setTip(
        r.removed > 0
          ? `已释放 ${fmtBytes(r.released)}（${r.removed} 个文件）`
          : '暂无可释放的缓存',
      )
    } catch (e) {
      setTip(`释放失败：${String(e)}`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="cache-card glass-soft">
      <div className="cache-card-main">
        <span className="stat-label">
          <HardDrive size={14} strokeWidth={2} /> 本地缓存
        </span>
        <b className="cache-size">{usage ? fmtBytes(usage.bytes) : '—'}</b>
        <em className="stat-sub">
          {usage ? `${usage.count} 首已缓存 · 下次播放免下载` : '正在读取…'}
        </em>
      </div>
      <div className="cache-card-side">
        {confirming ? (
          <>
            <span className="cache-confirm-text">
              将删除全部缓存音频，下次播放需重新下载。确定？
            </span>
            <div className="cache-confirm-actions">
              <button type="button" className="seg" onClick={() => setConfirming(false)}>
                取消
              </button>
              <button type="button" className="seg danger" onClick={() => void doRelease()}>
                确定释放
              </button>
            </div>
          </>
        ) : (
          <button
            type="button"
            className="seg cache-release-btn"
            disabled={busy || (usage?.count ?? 0) === 0}
            onClick={() => setConfirming(true)}
          >
            <Trash2 size={14} strokeWidth={2} />
            {busy ? '释放中…' : '释放缓存'}
          </button>
        )}
        {tip && (
          <p className="cache-tip" role="status" aria-live="polite">
            {tip}
          </p>
        )}
      </div>
    </div>
  )
}

/**
 * 听歌报告：本地记录统计，纯前端无服务器。
 * 汇总「今天 / 累计」的播放次数与收听时长，并列出今日榜、总榜。
 */
export default function StatsPage() {
  const { queue, favorites, playlists, loadAndPlay } = usePlayer()
  // 惰性初值直接读一次统计：避免在 effect 体内同步 setState（会触发级联渲染，
  // 也是 react-hooks/set-state-in-effect 报的那条）。effect 只负责起定时器。
  const [stats, setStats] = useState<StatsSummary>(getStats)
  // 时段地图与概览一次刷新：两者同源于 localStorage，分开读两次会在同一 tick
  // 里出现「卡片已更新、地图还是上一版」的错位。
  const [map, setMap] = useState<ListeningMapData>(getListeningMap)
  // 无法播放时的可见反馈（否则点击像坏掉一样毫无动静）
  const [tip, setTip] = useState('')

  const refresh = () => {
    setStats(getStats())
    setMap(getListeningMap())
  }
  useEffect(() => {
    // 播放中每 5 秒刷新一次时长，让「今日已听」随收听实时增长
    const timer = window.setInterval(refresh, 5000)
    return () => window.clearInterval(timer)
  }, [])

  /**
   * 按复合主键找歌：先查队列，再查收藏与歌单（它们保存着完整元数据，含封面/时长）。
   * 统计页是全量历史，被点击的歌绝大多数早已不在队列里，只查队列必然落空。
   */
  const lookup = (key: string): Song | undefined =>
    queue.find((s) => keyOf(s) === key) ??
    favorites.find((s) => keyOf(s) === key) ??
    playlists.flatMap((p) => p.songs).find((s) => keyOf(s) === key)

  /**
   * 用统计项里保存的身份重建 Song。统计项存了 key（「平台:id」）、歌名、歌手与时长，
   * 这几样已足够重新取源播放——不该因为歌已不在队列就点了没反应。
   * duration 用于让进度条总长在取源完成前也有值（否则时长未知会导致进度条被禁用）。
   */
  const rebuild = (e: PlayStatsEntry): Song | null => {
    const sep = e.key.indexOf(':')
    if (sep <= 0) return null
    const source = e.key.slice(0, sep) as MusicSource
    if (!SOURCE_LIST.includes(source)) return null
    const id = e.key.slice(sep + 1)
    if (!id) return null
    // cover 一并带上：重建出的 Song 会直接进播放队列，缺封面会退回占位图
    return { id, source, name: e.name, artists: e.artist, duration: e.duration, cover: e.cover }
  }

  const playEntry = (e: PlayStatsEntry) => {
    const song = lookup(e.key) ?? rebuild(e)
    if (!song) {
      setTip(`《${e.name}》的曲目信息已失效，无法播放`)
      return
    }
    setTip('')
    loadAndPlay(song, undefined, true)
  }
  // 封面优先取队列/收藏/歌单里的实时数据（能拿到最新封面），落空则回退统计项自带的历史封面。
  // 统计页是全量历史，绝大多数歌早已不在那三个集合里，只靠 lookup 会整页无封面。
  const coverOf = (e: PlayStatsEntry) => lookup(e.key)?.cover ?? e.cover

  return (
    <section className="page stats-page">
      <div className="scroller">
        <div className="page-pad stats-pad">
          <header className="stats-head">
            <div className="stats-head-row">
              <h1 className="stats-head-title">
                <BarChart3 size={18} strokeWidth={2} />
                听歌统计
              </h1>
              <button
                type="button"
                className="icon-btn ghost stats-refresh"
                title="刷新统计"
                aria-label="刷新统计"
                onClick={refresh}
              >
                <RefreshCw size={15} strokeWidth={2} />
              </button>
            </div>
            <p className="stats-head-sub">
              本地记录，仅存于本机 · 不上传
              <em className="stats-head-tip">
                （数据实时记录，本页每 5 秒自动刷新，也可点右上角刷新）
              </em>
            </p>
            {/* 点击统计行无法播放时的反馈：此前是静默 return，点了毫无动静 */}
            {tip && (
              <p className="stats-tip" role="status" aria-live="polite">
                {tip}
              </p>
            )}
          </header>

          <div className="stats-cards">
            <div className="stat-card glass-soft">
              <span className="stat-label">
                <Flame size={14} strokeWidth={2} /> 今日已听
              </span>
              <b className="stat-num">{fmtDuration(stats.todaySeconds)}</b>
              <em className="stat-sub">累计 {stats.todayPlayCount} 次播放</em>
            </div>
            <div className="stat-card glass-soft">
              <span className="stat-label">
                <Clock size={14} strokeWidth={2} /> 累计收听
              </span>
              <b className="stat-num">{fmtDuration(stats.totalSeconds)}</b>
              <em className="stat-sub">累计 {stats.totalPlayCount} 次播放</em>
            </div>
          </div>

          <CacheCard />

          {stats.todaySong && (
            <div className="stats-hero glass-soft">
              <div className="stats-hero-cover">
                {coverOf(stats.todaySong) ? (
                  <img src={coverUrl(coverOf(stats.todaySong)!)} alt="" />
                ) : (
                  <span className="thumb-empty" />
                )}
              </div>
              <div className="stats-hero-body">
                <span className="stats-hero-tag">今日单曲循环</span>
                <b className="truncate">{stats.todaySong.name}</b>
                <em className="truncate">{stats.todaySong.artist || '未知歌手'}</em>
                <i className="stats-hero-meta">
                  {stats.todaySong.plays} 次 · 约 {fmtDuration(stats.todaySong.seconds)}
                </i>
              </div>
            </div>
          )}

          <ListeningMap data={map} />

          <div className="stats-columns">
            <section className="stats-col">
              <h2 className="stats-col-title">今日热门</h2>
              {stats.topToday.length === 0 ? (
                <p className="stats-empty">今天还没怎么听，去放几首吧～</p>
              ) : (
                stats.topToday.map((e) => (
                  <StatsRow key={e.key} entry={e} cover={coverOf(e)} onPlay={() => playEntry(e)} />
                ))
              )}
            </section>
            <section className="stats-col">
              <h2 className="stats-col-title">总榜</h2>
              {stats.topAll.length === 0 ? (
                <p className="stats-empty">还没有收听记录</p>
              ) : (
                stats.topAll.map((e) => (
                  <StatsRow key={e.key} entry={e} cover={coverOf(e)} onPlay={() => playEntry(e)} />
                ))
              )}
            </section>
          </div>
        </div>
      </div>
    </section>
  )
}
