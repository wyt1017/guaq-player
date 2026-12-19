import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import {
  Activity,
  CalendarDays,
  Cloud,
  Clock,
  Flame,
  HardDrive,
  RefreshCw,
  Trash2,
} from 'lucide-react'
import { keyOf, SOURCE_LIST, usePlayer } from '../hooks/usePlayer'
import type { MusicSource, Song } from '../hooks/usePlayer'
import { flushActiveTrack, fmtDuration, getStatsReport } from '../lib/playStats'
import type { ArtistEntry, PlayStatsEntry, StatsReport } from '../lib/playStats'
import { backfillCovers } from '../lib/coverBackfill'
import CoverThumb from './CoverThumb'
import ListeningMap from './ListeningMap'
import PageHeader from './ui/PageHeader'
import IconButton from './ui/IconButton'
import Card from './ui/Card'
import Button from './ui/Button'
import Segmented from './ui/Segmented'

interface StatsPageProps {
  /** 账号面板已搬到设置页「账号与数据」；这里只保留直达入口 */
  onOpenSettings: () => void
}

const WEEKDAY_CHARS = ['日', '一', '二', '三', '四', '五', '六']

/** 字节数 → 人类可读（1.0 GB / 234.5 MB / 512 KB） */
function fmtBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 MB'
  const mb = n / (1024 * 1024)
  if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB`
  if (mb >= 1) return `${mb.toFixed(1)} MB`
  return `${Math.max(1, Math.round(n / 1024))} KB`
}

/** 小时标签：无数据（-1）→ "—" */
function hourLabel(h: number): string {
  return h < 0 ? '—' : `${h} 点`
}

function weekLabel(day: string): string {
  const d = new Date(`${day}T00:00:00`)
  return Number.isNaN(d.getTime()) ? day : `周${WEEKDAY_CHARS[d.getDay()]}`
}

/** 概览数字卡：口径与旧版一致（点开 = starts，听完 = plays） */
function KpiCard({
  icon,
  label,
  value,
  sub,
  tone,
}: {
  icon: ReactNode
  label: string
  value: string
  sub: string
  tone: 'primary' | 'secondary' | 'ok' | 'accent'
}) {
  return (
    <div className={`stats-kpi-card tone-${tone}`}>
      <div className="stats-kpi-top">
        <span className="stats-kpi-label">{label}</span>
        <span className="stats-kpi-ic" aria-hidden="true">
          {icon}
        </span>
      </div>
      <b className="stats-kpi-val">{value}</b>
      <span className="stats-kpi-sub">{sub}</span>
    </div>
  )
}

interface BarItem {
  key: string
  label: string
  value: number
  title: string
  isToday?: boolean
  isPeak?: boolean
}

function Bars({
  items,
  dense = false,
  ariaLabel,
}: {
  items: BarItem[]
  dense?: boolean
  ariaLabel: string
}) {
  const max = Math.max(1, ...items.map((i) => i.value))
  return (
    <div className={`stats-bars${dense ? ' is-dense' : ''}`} role="img" aria-label={ariaLabel}>
      {items.map((it) => (
        <div
          key={it.key}
          className={`stats-bar-col${it.isToday ? ' is-today' : ''}${it.isPeak ? ' is-peak' : ''}`}
          title={it.title}
        >
          <div className="stats-bar-track">
            <div
              className={`stats-bar${it.value <= 0 ? ' is-empty' : ''}`}
              style={{
                height: it.value > 0 ? `${Math.max(6, Math.round((it.value / max) * 100))}%` : '3%',
              }}
            />
          </div>
          <span className="stats-bar-label">{it.label}</span>
        </div>
      ))}
    </div>
  )
}

/** 一行歌手统计（不可播放：歌手本身没有可播的「一首歌」） */
function ArtistRow({ entry, rank, max }: { entry: ArtistEntry; rank: number; max: number }) {
  const pct = max > 0 ? Math.max(4, Math.round((entry.seconds / max) * 100)) : 0
  return (
    <div
      className="stats-artist-row"
      title={`${entry.name} · ${entry.plays} 次播放 · ${fmtDuration(entry.seconds)}`}
    >
      <span className="stats-artist-rank">{rank}</span>
      <CoverThumb cover={entry.cover} name={entry.name} className="stats-artist-cover" />
      <span className="stats-artist-main">
        <b className="truncate">{entry.name}</b>
        <span className="stats-artist-bar">
          <i style={{ width: `${pct}%` }} />
        </span>
      </span>
      <span className="stats-artist-count">{entry.plays} 次</span>
    </div>
  )
}

/** 紧凑歌曲行（今日热门 / 总榜）：点击即按既有重建逻辑播放 */
function MiniSongRow({
  entry,
  cover,
  rank,
  onPlay,
}: {
  entry: PlayStatsEntry
  cover?: string
  rank: number
  onPlay: () => void
}) {
  return (
    <button
      type="button"
      className="stats-mini-row"
      title={`播放《${entry.name}》 · 听完 ${entry.plays} 次 · ${fmtDuration(entry.seconds)}`}
      onClick={onPlay}
    >
      <span className="stats-mini-rank">{rank}</span>
      <CoverThumb cover={cover} name={entry.name} className="stats-mini-cover" />
      <span className="stats-mini-main">
        <b className="truncate">{entry.name}</b>
        <em className="truncate">{entry.artist || '未知歌手'}</em>
      </span>
      <span className="stats-mini-meta">{entry.plays} 次</span>
    </button>
  )
}

/** 本地缓存入口（原缓存卡片收进页头动作区）：释放只动音频缓存，不碰听歌统计 */
function CacheControl() {
  const isDesktop = typeof window !== 'undefined' && !!window.guaq?.isDesktop
  const [usage, setUsage] = useState<{ bytes: number; count: number } | null>(null)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [tip, setTip] = useState('')
  const rootRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!isDesktop || !window.guaq) return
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
  }, [isDesktop])

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [open])

  if (!isDesktop) return null

  const doRelease = async () => {
    if (!window.guaq) return
    setBusy(true)
    setTip('')
    try {
      const r = await window.guaq.cacheRelease()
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
    <div className="stats-cache-wrap" ref={rootRef}>
      <Button
        size="sm"
        variant="secondary"
        icon={<HardDrive size={14} strokeWidth={2} />}
        title="本地音频缓存（不清听歌统计）"
        aria-expanded={open}
        onClick={() => {
          setOpen((v) => !v)
          setTip('')
        }}
      >
        {usage ? `缓存 ${fmtBytes(usage.bytes)}` : '本地缓存'}
      </Button>
      {open && (
        <div className="stats-cache-pop glass-float" role="dialog" aria-label="本地缓存">
          <div className="stats-cache-head">
            <b>本地缓存</b>
            <span>
              {usage ? `${fmtBytes(usage.bytes)} · ${usage.count} 首已缓存` : '正在读取…'}
            </span>
          </div>
          <p className="stats-cache-desc">
            释放会删除全部缓存音频，下次播放需重新下载；<b>不会影响听歌统计</b>。
          </p>
          <div className="stats-cache-actions">
            <Button size="sm" variant="ghost" onClick={() => setOpen(false)}>
              取消
            </Button>
            <Button
              size="sm"
              variant="danger"
              icon={<Trash2 size={13} strokeWidth={2} />}
              disabled={busy || (usage?.count ?? 0) === 0}
              onClick={() => void doRelease()}
            >
              {busy ? '释放中…' : '释放缓存'}
            </Button>
          </div>
          {tip && (
            <p className="stats-cache-tip" role="status" aria-live="polite">
              {tip}
            </p>
          )}
        </div>
      )}
    </div>
  )
}

/**
 * 听歌统计：一屏完整展示（1460×900 / 1280×800 均不产生整页滚动）。
 *
 * 版面：4 个 KPI → 趋势/收听之最两卡 → 最常听歌手 / 今日焦点 / 更多榜单三卡。
 * 旧统计页的全部视角都保留：
 *  - 14 天趋势、24 小时时段收进趋势卡的分段页签；
 *  - 今日热门、总榜、收听时间地图收进「更多」卡片的页签；
 *  - 今日焦点、缓存释放（页头弹层）、自动刷新、封面补齐、点击播放全部保留。
 * 不展示「曲风分布」：本地没有可信的曲风数据源（只有网易 4 个曲风榜的命中 ∩，
 * 既不含华语流行又会多榜重叠、且只在生成日推时才更新），画出来的比例是失真的；
 * 改为展示真实可算的「收听之最」（`digest.longest`，累计时长最长的一首）。
 */
export default function StatsPage({ onOpenSettings }: StatsPageProps) {
  const { queue, favorites, playlists, playSong } = usePlayer()
  const [report, setReport] = useState<StatsReport>(getStatsReport)
  const { summary: stats, map, digest } = report
  const [tip, setTip] = useState('')
  const [chartTab, setChartTab] = useState<'week' | 'trend' | 'hour'>('week')
  const [moreTab, setMoreTab] = useState<'today' | 'all' | 'map'>('today')

  useEffect(() => {
    // 每次刷新前先把「正在播的这一段」结算落盘，再读存档：
    // 否则播放中的秒数最多要等周期 flush（30 秒）才出现，统计页看起来像没记上。
    const tick = () => {
      flushActiveTrack()
      setReport(getStatsReport())
    }
    tick()
    const timer = window.setInterval(tick, 5000)
    return () => window.clearInterval(timer)
  }, [])

  // 老存档没有 cover 字段（后加的），进页时后台串行补一轮
  useEffect(() => {
    let alive = true
    void backfillCovers().then((n) => {
      if (alive && n > 0) setReport(getStatsReport())
    })
    return () => {
      alive = false
    }
  }, [])

  const refresh = () => {
    flushActiveTrack()
    setReport(getStatsReport())
  }

  /** 按复合主键找歌：先查队列，再查收藏与歌单 */
  const lookup = (key: string): Song | undefined =>
    queue.find((s) => keyOf(s) === key) ??
    favorites.find((s) => keyOf(s) === key) ??
    playlists.flatMap((p) => p.songs).find((s) => keyOf(s) === key)

  /** 用统计项里保存的身份重建 Song，已不在队列的歌也能点了就播 */
  const rebuild = (e: PlayStatsEntry): Song | null => {
    const sep = e.key.indexOf(':')
    if (sep <= 0) return null
    const source = e.key.slice(0, sep) as MusicSource
    if (!SOURCE_LIST.includes(source)) return null
    const id = e.key.slice(sep + 1)
    if (!id) return null
    return { id, source, name: e.name, artists: e.artist, duration: e.duration, cover: e.cover }
  }

  const playEntry = (e: PlayStatsEntry) => {
    const song = lookup(e.key) ?? rebuild(e)
    if (!song) {
      setTip(`《${e.name}》的曲目信息已失效，无法播放`)
      return
    }
    setTip('')
    playSong(song)
  }

  const coverOf = (e: PlayStatsEntry) => lookup(e.key)?.cover ?? e.cover

  // 趋势卡数据：全部来自既有 digest（daily / hourly），不新增统计口径
  const weekPoints = digest.daily.slice(-7)
  const weekTotal = weekPoints.reduce((s, d) => s + d.seconds, 0)
  const trendTotal = digest.daily.reduce((s, d) => s + d.seconds, 0)
  const peakDay = digest.daily.reduce<{ label: string; seconds: number } | null>(
    (best, d) => (d.seconds > (best?.seconds ?? 0) ? d : best),
    null,
  )
  const hourlyTotal = digest.hourly.reduce((s, v) => s + v, 0)
  const nightSeconds = digest.hourly.slice(0, 6).reduce((s, v) => s + v, 0)
  const nightPct = hourlyTotal > 0 ? Math.round((nightSeconds / hourlyTotal) * 100) : 0

  const weekItems: BarItem[] = weekPoints.map((d) => ({
    key: d.day,
    label: d.isToday ? '今天' : weekLabel(d.day),
    value: d.seconds,
    title: `${d.day} · ${d.seconds > 0 ? `听了 ${fmtDuration(d.seconds)}` : '没有收听'}`,
    isToday: d.isToday,
  }))
  const trendItems: BarItem[] = digest.daily.map((d) => ({
    key: d.day,
    label: d.label,
    value: d.seconds,
    title: `${d.label} · ${d.seconds > 0 ? `听了 ${fmtDuration(d.seconds)}` : '没有收听'}`,
    isToday: d.isToday,
  }))
  const hourItems: BarItem[] = digest.hourly.map((v, h) => ({
    key: String(h),
    label: h % 3 === 0 ? String(h) : '',
    value: v,
    title: `${h}:00 · ${v > 0 ? fmtDuration(v) : '没有收听'}`,
    isPeak: h === digest.hourlyPeakHour,
  }))

  const chartTitle =
    chartTab === 'week' ? '本周听歌' : chartTab === 'trend' ? '最近 14 天' : '一天中的收听时段'
  const chartDesc =
    chartTab === 'week'
      ? weekTotal > 0
        ? `最近 7 天共 ${fmtDuration(weekTotal)}`
        : '最近 7 天还没有收听记录'
      : chartTab === 'trend'
        ? trendTotal > 0
          ? `合计 ${fmtDuration(trendTotal)}，单日最高 ${peakDay?.label ?? '—'} ${peakDay ? fmtDuration(peakDay.seconds) : ''}`
          : '还没有可绘制的收听记录'
        : hourlyTotal > 0
          ? `最常在 ${hourLabel(digest.hourlyPeakHour)} 收听 · 深夜占 ${nightPct}%`
          : '再听几首，这里会长出你的作息曲线'

  // 展示完整歌手榜（digest 已按收听时长排好、最多 12 位）；列表容器内滚动，
  // 不再 slice 截成 5 个——截断会让用户误以为历史歌手数据丢了
  const topArtists = digest.artists
  const artistMax = topArtists[0]?.seconds ?? 0
  const activeMoreList = moreTab === 'today' ? stats.topToday : stats.topAll
  const moreTitle = moreTab === 'today' ? '今日热门' : moreTab === 'all' ? '总榜' : '收听时段'
  const moreDesc =
    moreTab === 'today'
      ? '点击任意歌曲重新播放'
      : moreTab === 'all'
        ? '按完整播放次数排序'
        : '24 小时 × 7 天，格子越亮听得越久'

  return (
    <section className="view-page stats-view" aria-label="听歌统计">
      <PageHeader
        eyebrow="STATS"
        title="听歌统计"
        subtitle="记录每一次认真听完的歌 · 每 5 秒自动刷新"
        actions={
          <>
            <CacheControl />
            <IconButton label="刷新统计" title="刷新统计" onClick={refresh}>
              <RefreshCw size={15} strokeWidth={2} />
            </IconButton>
            <Button
              size="sm"
              variant="secondary"
              icon={<Cloud size={14} strokeWidth={2} />}
              onClick={onOpenSettings}
            >
              账号与云同步
            </Button>
          </>
        }
      />

      {tip && (
        <div className="stats-tip glass-float" role="status" aria-live="polite">
          {tip}
        </div>
      )}

      {/* 第一行：四个关键数字（点开 = starts，听完 = plays，口径同旧版） */}
      <div className="stats-kpi">
        <KpiCard
          tone="primary"
          icon={<Flame size={15} strokeWidth={2} />}
          label="今日已听"
          value={fmtDuration(stats.todaySeconds)}
          sub={`点开 ${stats.todayStartCount} 次 · 听完 ${stats.todayPlayCount} 次`}
        />
        <KpiCard
          tone="secondary"
          icon={<Clock size={15} strokeWidth={2} />}
          label="累计收听"
          value={fmtDuration(stats.totalSeconds)}
          sub={`点开 ${stats.totalStartCount} 次 · 听完 ${stats.totalPlayCount} 次`}
        />
        <KpiCard
          tone="ok"
          icon={<CalendarDays size={15} strokeWidth={2} />}
          label="连续收听"
          value={`${digest.streakDays} 天`}
          sub={`累计覆盖 ${digest.activeDays} 天`}
        />
        <KpiCard
          tone="accent"
          icon={<Activity size={15} strokeWidth={2} />}
          label="日均收听"
          value={fmtDuration(digest.avgSecondsPerActiveDay)}
          sub={
            digest.firstDay
              ? `自 ${digest.firstDay.slice(5).replace('-', '/')} 起记录`
              : '还没有记录'
          }
        />
      </div>

      {/* 第二行：趋势（周/14天/时段可切） + 收听之最（累计时长最长的一首） */}
      <div className="stats-two">
        <Card
          className="stats-card stats-chart-card"
          title={chartTitle}
          desc={chartDesc}
          actions={
            <Segmented<'week' | 'trend' | 'hour'>
              ariaLabel="切换趋势视图"
              className="stats-mini-seg"
              value={chartTab}
              onChange={setChartTab}
              options={[
                { value: 'week', label: '本周' },
                { value: 'trend', label: '14 天' },
                { value: 'hour', label: '时段' },
              ]}
            />
          }
        >
          {chartTab === 'week' && (
            <Bars items={weekItems} ariaLabel={`本周听歌：共 ${fmtDuration(weekTotal)}`} />
          )}
          {chartTab === 'trend' && (
            <Bars
              items={trendItems}
              dense
              ariaLabel={`最近 14 天收听趋势：合计 ${fmtDuration(trendTotal)}`}
            />
          )}
          {chartTab === 'hour' && (
            <Bars
              items={hourItems}
              dense
              ariaLabel={`一天中的收听时段：峰值 ${hourLabel(digest.hourlyPeakHour)}，深夜 0 到 6 点占 ${nightPct}%`}
            />
          )}
        </Card>

        <Card className="stats-card stats-longest-card" title="收听之最" desc="累计听得最久的一首">
          {digest.longest ? (
            <button
              type="button"
              className="stats-spot-main stats-longest-main"
              title="点击播放"
              onClick={() => {
                const e = digest.longest
                if (e) playEntry(e)
              }}
            >
              <CoverThumb
                cover={coverOf(digest.longest)}
                name={digest.longest.name}
                className="stats-spot-cover"
              />
              <span className="stats-spot-body">
                <span className="stats-spot-tag">最长收听</span>
                <b className="truncate">{digest.longest.name}</b>
                <em className="truncate">{digest.longest.artist || '未知歌手'}</em>
                <i className="stats-spot-meta">
                  累计约 {fmtDuration(digest.longest.seconds)} · 完整播放 {digest.longest.plays} 次
                </i>
              </span>
            </button>
          ) : (
            <p className="stats-empty">还没有收听记录。听几首歌后，这里会显示你听得最久的一首。</p>
          )}
        </Card>
      </div>

      {/* 第三行：最常听歌手 + 今日焦点 + 更多榜单/时段地图 */}
      <div className="stats-bottom">
        <Card
          className="stats-card stats-artists-card"
          title="最常听的歌手"
          desc="按收听时长排序 · 完整播放计"
        >
          {topArtists.length === 0 ? (
            <p className="stats-empty">还没有歌手数据，去听几首歌吧～</p>
          ) : (
            <div className="stats-artist-list">
              {topArtists.map((a, i) => (
                <ArtistRow key={a.name} entry={a} rank={i + 1} max={artistMax} />
              ))}
            </div>
          )}
        </Card>

        <Card className="stats-card stats-focus-card" title="今日焦点" desc="今天循环最多的一首">
          {stats.todaySong ? (
            <button
              type="button"
              className="stats-spot-main"
              title="点击播放"
              onClick={() => {
                const e = stats.todaySong
                if (e) playEntry(e)
              }}
            >
              <CoverThumb
                cover={coverOf(stats.todaySong)}
                name={stats.todaySong.name}
                className="stats-spot-cover"
              />
              <span className="stats-spot-body">
                <span className="stats-spot-tag">单曲循环</span>
                <b className="truncate">{stats.todaySong.name}</b>
                <em className="truncate">{stats.todaySong.artist || '未知歌手'}</em>
                <i className="stats-spot-meta">
                  听完 {stats.todaySong.plays} 次 · 约 {fmtDuration(stats.todaySong.seconds)}
                </i>
              </span>
            </button>
          ) : (
            <p className="stats-empty">
              今天还没开始听。放一首歌，这里会显示今天循环最多的那一首。
            </p>
          )}
          <div className="stats-spot-foot">
            <span>
              <b>{fmtDuration(stats.todaySeconds)}</b>
              <em>今日时长</em>
            </span>
            <span>
              <b>{stats.todayPlayCount}</b>
              <em>有效播放</em>
            </span>
            <span>
              <b>{stats.todaySongCount}</b>
              <em>今日曲目</em>
            </span>
          </div>
        </Card>

        <section className="ui-card stats-card stats-more-card">
          <header className="stats-more-head">
            <div className="stats-more-title-wrap">
              <h2 className="ui-card-title">{moreTitle}</h2>
              <p className="ui-card-desc">{moreDesc}</p>
            </div>
            <Segmented<'today' | 'all' | 'map'>
              ariaLabel="切换更多统计"
              className="stats-mini-seg"
              value={moreTab}
              onChange={setMoreTab}
              options={[
                { value: 'today', label: '今日' },
                { value: 'all', label: '总榜' },
                { value: 'map', label: '时段' },
              ]}
            />
          </header>
          <div className="stats-more-body">
            {moreTab === 'map' ? (
              <ListeningMap data={map} compact />
            ) : activeMoreList.length === 0 ? (
              <p className="stats-empty">
                {moreTab === 'today' ? '今天还没怎么听，去放几首吧～' : '还没有收听记录'}
              </p>
            ) : (
              <div className="stats-mini-list">
                {activeMoreList.map((e, i) => (
                  <MiniSongRow
                    key={e.key}
                    entry={e}
                    cover={coverOf(e)}
                    rank={i + 1}
                    onPlay={() => playEntry(e)}
                  />
                ))}
              </div>
            )}
          </div>
        </section>
      </div>
    </section>
  )
}
