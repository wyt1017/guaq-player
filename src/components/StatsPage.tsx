import { useEffect, useState } from 'react'
import { BarChart3, Clock, Flame, RefreshCw } from 'lucide-react'
import { keyOf, usePlayer } from '../hooks/usePlayer'
import { getStats } from '../lib/playStats'
import type { PlayStatsEntry, StatsSummary } from '../lib/playStats'
import { coverUrl } from '../lib/mediaUrl'

const EMPTY: StatsSummary = {
  todaySong: null,
  todayPlayCount: 0,
  todaySeconds: 0,
  totalPlayCount: 0,
  totalSeconds: 0,
  topToday: [],
  topAll: [],
}

function fmtDuration(sec: number): string {
  if (sec < 60) return `${Math.round(sec)} 秒`
  const m = Math.floor(sec / 60)
  if (m < 60) return `${m} 分钟`
  return `${Math.floor(m / 60)} 小时 ${m % 60} 分钟`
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
 * 听歌报告：本地记录统计，纯前端无服务器。
 * 汇总「今天 / 累计」的播放次数与收听时长，并列出今日榜、总榜。
 */
export default function StatsPage() {
  const { queue, loadAndPlay } = usePlayer()
  const [stats, setStats] = useState<StatsSummary>(EMPTY)

  const refresh = () => setStats(getStats())
  useEffect(() => {
    refresh()
    // 播放中每 5 秒刷新一次时长，让「今日已听」随收听实时增长
    const timer = window.setInterval(refresh, 5000)
    return () => window.clearInterval(timer)
  }, [])

  const playEntry = (e: PlayStatsEntry) => {
    const song = queue.find((s) => keyOf(s) === e.key)
    if (song) loadAndPlay(song)
  }
  const coverOf = (e: PlayStatsEntry) => queue.find((s) => keyOf(s) === e.key)?.cover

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
