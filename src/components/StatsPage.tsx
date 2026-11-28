import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import {
  Activity,
  BarChart3,
  CalendarDays,
  Clock,
  Cloud,
  Flame,
  HardDrive,
  Mic2,
  RefreshCw,
  Settings2,
  Trash2,
  TrendingUp,
} from 'lucide-react'
import { keyOf, usePlayer } from '../hooks/usePlayer'
import { SOURCE_LIST } from '../hooks/usePlayer'
import type { MusicSource, Song } from '../hooks/usePlayer'
import { fmtDuration, getStatsReport } from '../lib/playStats'
import type { ArtistEntry, DailyPoint, PlayStatsEntry, StatsReport } from '../lib/playStats'
import { backfillCovers } from '../lib/coverBackfill'
import CoverThumb from './CoverThumb'
import ListeningMap from './ListeningMap'

/** 账号面板已搬到设置页；这里只保留一个跳转入口，避免两处各渲染一份。 */
interface StatsPageProps {
  onOpenSettings: () => void
}

/**
 * 统计页的滚动位置（进程内记忆）。
 * 这页很长，用户常滚到「歌手/云端同步」再切去别处；不记的话每次回来都回到顶部。
 */
let lastStatsScrollTop = 0

/** 字节数 → 人类可读（1.0 GB / 234.5 MB / 512 KB） */
function fmtBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 MB'
  const mb = n / (1024 * 1024)
  if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB`
  if (mb >= 1) return `${mb.toFixed(1)} MB`
  return `${Math.max(1, Math.round(n / 1024))} KB`
}

/** 小时 → "23 点"；无数据（-1）→ "—" */
function hourLabel(h: number): string {
  return h < 0 ? '—' : `${h} 点`
}

/** 一行歌曲统计 */
function StatsRow({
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
      <span className="stats-rank">{rank}</span>
      <CoverThumb cover={cover} name={entry.name} />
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

/** 一行歌手统计（不可播放：歌手本身没有可播的「一首歌」） */
function ArtistRow({ entry, rank }: { entry: ArtistEntry; rank: number }) {
  return (
    <div className="row stats-arow">
      <span className="stats-rank">{rank}</span>
      <CoverThumb cover={entry.cover} name={entry.name} />
      <span className="row-main">
        <b className="truncate">{entry.name}</b>
        <em className="truncate">{entry.plays} 次播放</em>
      </span>
      <span className="stat-value">
        <b>{fmtDuration(entry.seconds)}</b>
      </span>
    </div>
  )
}

/** 概览数字卡 */
function KpiCard({
  icon,
  label,
  value,
  sub,
}: {
  icon: ReactNode
  label: string
  value: string
  sub: string
}) {
  return (
    <div className="stat-card glass-soft">
      <span className="stat-label">
        {icon} {label}
      </span>
      <b className="stat-num">{value}</b>
      <em className="stat-sub">{sub}</em>
    </div>
  )
}

/**
 * 14 天收听趋势柱状图。
 *
 * 纯 CSS 柱（不引图表库）：只有「一天一根、高度按时长」这一种信息，
 * 上 canvas/SVG 反而要多维护一套尺寸监听；用 flex 柱 + 像素高度，
 * 窗口变宽变窄都能自适应。
 *
 * 空天保留 3px 的底座（而不是 0）：否则那一列完全消失，x 轴标签会
 * 和相邻列挤在一起，看起来像「那天不存在」而不是「那天没听」。
 */
function TrendChart({ daily }: { daily: DailyPoint[] }) {
  const max = Math.max(1, ...daily.map((d) => d.seconds))
  const total = daily.reduce((s, d) => s + d.seconds, 0)
  const peak = daily.reduce<DailyPoint | null>(
    (best, d) => (d.seconds > (best?.seconds ?? 0) ? d : best),
    null,
  )
  const hasData = total > 0

  return (
    <section className="stats-panel glass-soft">
      <header className="panel-head">
        <h2 className="panel-title">
          <TrendingUp size={14} strokeWidth={2} />
          最近 14 天
        </h2>
        <p className="panel-sub">
          {hasData
            ? `合计 ${fmtDuration(total)}，平均每天 ${fmtDuration(total / daily.length)}`
            : '还没有可绘制的收听记录'}
        </p>
      </header>

      <div
        className="trend"
        role="img"
        aria-label={
          hasData && peak
            ? `最近 14 天收听趋势：合计 ${fmtDuration(total)}，单日最高 ${peak.label} 的 ${fmtDuration(peak.seconds)}`
            : '最近 14 天没有收听记录'
        }
      >
        {daily.map((d) => (
          <div
            key={d.day}
            className="trend-col"
            title={`${d.label} · ${d.seconds > 0 ? `听了 ${fmtDuration(d.seconds)}` : '没有收听'}`}
          >
            <span
              className={`trend-bar${d.seconds > 0 ? '' : ' is-empty'}${d.isToday ? ' is-today' : ''}`}
              /* 高度用 px 而不是 %：柱子外层是 flex 列，百分比高度要依赖
                 「父容器高度是否可解析」，在 flex 链里各浏览器表现不一；
                 这里上限固定 112px，写死像素最稳，窗口变宽只是柱子变粗。 */
              style={{
                height: `${d.seconds > 0 ? Math.max(5, Math.round((d.seconds / max) * 112)) : 3}px`,
              }}
            />
            <i className={`trend-x${d.isToday ? ' is-today' : ''}`}>{d.label}</i>
          </div>
        ))}
      </div>

      <footer className="panel-foot">
        <span className="panel-fact">
          <CalendarDays size={12} strokeWidth={2} />
          最高单日 <b>{peak && peak.seconds > 0 ? peak.label : '—'}</b>
          {peak && peak.seconds > 0 ? ` · ${fmtDuration(peak.seconds)}` : ''}
        </span>
      </footer>
    </section>
  )
}

/**
 * 24 小时收听时段分布。
 *
 * 只画 0–23 共 24 根柱，x 轴每 3 小时标一次数字：24 个全标在窄窗口里会糊成一片，
 * 而「几点听得多」本来就看个大致形状，不需要逐点读数（精确值在 hover 的 title 里）。
 */
function HourlyChart({ hourly, peakHour }: { hourly: number[]; peakHour: number }) {
  const max = Math.max(1, ...hourly)
  const total = hourly.reduce((s, v) => s + v, 0)
  const nightSeconds = hourly.slice(0, 6).reduce((s, v) => s + v, 0)
  const nightPct = total > 0 ? Math.round((nightSeconds / total) * 100) : 0

  return (
    <section className="stats-panel glass-soft">
      <header className="panel-head">
        <h2 className="panel-title">
          <Clock size={14} strokeWidth={2} />
          一天中的收听时段
        </h2>
        <p className="panel-sub">
          {total > 0
            ? `最常在 ${hourLabel(peakHour)} 收听 · 深夜占 ${nightPct}%`
            : '再听几首，这里会长出你的作息曲线'}
        </p>
      </header>

      <div
        className="hourly"
        role="img"
        aria-label={
          total > 0
            ? `一天中的收听时段：峰值在 ${hourLabel(peakHour)}，深夜 0 到 6 点占 ${nightPct}%`
            : '还没有小时级收听数据'
        }
      >
        {hourly.map((v, h) => (
          <div
            key={h}
            className="hourly-col"
            title={`${h}:00 · ${v > 0 ? fmtDuration(v) : '没有收听'}`}
          >
            <span
              className={`hourly-bar${v > 0 ? '' : ' is-empty'}${h === peakHour ? ' is-peak' : ''}`}
              style={{ height: `${v > 0 ? Math.max(5, Math.round((v / max) * 96)) : 3}px` }}
            />
            <i className="hourly-x">{h % 3 === 0 ? h : ''}</i>
          </div>
        ))}
      </div>

      <footer className="panel-foot">
        <span className="panel-fact">
          <Activity size={12} strokeWidth={2} />
          峰值 <b>{hourLabel(peakHour)}</b>
        </span>
        <span className="panel-fact">
          深夜 0–6 点 <b>{nightSeconds > 0 ? fmtDuration(nightSeconds) : '还没有'}</b>
        </span>
      </footer>
    </section>
  )
}

/**
 * 「今日焦点」卡：今天循环最多的一首 + 今日概览数字。
 *
 * 没有记录时**不隐藏整张卡**：它和右边的地图同处一行 grid，隐藏会让地图
 * 挤到左边一栏（宽度直接腰斩）。改为渲染一张占位卡，行结构保持不变。
 */
function TodaySpotlight({
  song,
  cover,
  todaySeconds,
  todayCount,
  songCount,
  onPlay,
}: {
  song: PlayStatsEntry | null
  cover?: string
  todaySeconds: number
  todayCount: number
  songCount: number
  onPlay: (e: PlayStatsEntry) => void
}) {
  return (
    <section className={`stats-spot glass-soft${song ? '' : ' is-empty'}`}>
      <header className="panel-head">
        <h2 className="panel-title">
          <Flame size={14} strokeWidth={2} />
          今日焦点
        </h2>
      </header>

      {song ? (
        <button type="button" className="spot-main" onClick={() => onPlay(song)} title="点击播放">
          <CoverThumb cover={cover} name={song.name} className="spot-cover" />
          <span className="spot-body">
            <span className="spot-tag">单曲循环</span>
            <b className="truncate">{song.name}</b>
            <em className="truncate">{song.artist || '未知歌手'}</em>
            <i className="spot-meta">
              听完 {song.plays} 次 · 约 {fmtDuration(song.seconds)}
            </i>
          </span>
        </button>
      ) : (
        <p className="spot-empty">今天还没开始听。放一首歌，这里会显示今天循环最多的那一首。</p>
      )}

      <footer className="spot-foot">
        <span className="spot-fact">
          <b>{fmtDuration(todaySeconds)}</b>
          <em>今日时长</em>
        </span>
        <span className="spot-fact">
          <b>{todayCount}</b>
          <em>今日有效播放</em>
        </span>
        <span className="spot-fact">
          <b>{songCount}</b>
          <em>今日曲目</em>
        </span>
      </footer>
    </section>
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
    <div className="cache-card cache-card-top glass-soft">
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
 *
 * 版面是「两行图表 + 一行焦点/地图 + 三栏榜单」的仪表盘结构：
 * 旧版是单列纵向堆叠（两个数字卡 → 缓存卡 → 横幅 → 地图 → 两栏榜单），
 * 在大窗口下每块都很矮、右侧还留白，整页显得空。现在把同量级的信息
 * 并到同一行的多栏里，既填满宽度，也把「今天 / 趋势 / 作息 / 排行」四种
 * 视角分层摆开，一屏能读完。
 */
export default function StatsPage({ onOpenSettings }: StatsPageProps) {
  const { queue, favorites, playlists, loadAndPlay } = usePlayer()
  // 惰性初值直接读一次统计：避免在 effect 体内同步 setState（会触发级联渲染，
  // 也是 react-hooks/set-state-in-effect 报的那条）。effect 只负责起定时器。
  // 三份数据（概览 / 地图 / 派生指标）由 getStatsReport 一次性读完，保证同源同刻。
  const [report, setReport] = useState<StatsReport>(getStatsReport)
  const { summary: stats, map, digest } = report
  // 无法播放时的可见反馈（否则点击像坏掉一样毫无动静）
  const [tip, setTip] = useState('')
  const scrollerRef = useRef<HTMLDivElement>(null)

  // 用 layout effect 在首帧绘制前恢复滚动位置，避免「先闪一下顶部再跳回去」。
  // StrictMode 下会跑两遍，但写入的是同一个值，无副作用。
  useLayoutEffect(() => {
    const el = scrollerRef.current
    if (el) el.scrollTop = lastStatsScrollTop
  }, [])

  useEffect(() => {
    // 播放中每 5 秒刷新一次时长，让「今日已听」随收听实时增长
    const timer = window.setInterval(() => setReport(getStatsReport()), 5000)
    return () => window.clearInterval(timer)
  }, [])

  // 老存档没有 cover 字段（后加的），进页时后台串行补一轮。
  // 补到一条就写回 localStorage，5 秒的定时刷新会自然把新封面带出来；
  // 末尾再显式刷一次，是为了让最后几条不必等下一个 5 秒。
  useEffect(() => {
    let alive = true
    void backfillCovers().then((n) => {
      if (alive && n > 0) setReport(getStatsReport())
    })
    return () => {
      alive = false
    }
  }, [])

  const refresh = () => setReport(getStatsReport())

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
      <div
        className="scroller"
        ref={scrollerRef}
        onScroll={(e) => {
          lastStatsScrollTop = e.currentTarget.scrollTop
        }}
      >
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
              {/* 原句是「本地记录，仅存于本机 · 不上传」，但同一屏下方就有
                  「上传本机历史 / 备份收藏与歌单 / 从云端恢复」，且登录状态下
                  当日时长每 5 分钟自动上报一次（useCloudSync）——两句话互相打脸。
                  改成如实描述：默认存本机，登录后同步。 */}
              听歌记录默认存本机 · 登录后每 5 分钟同步当日累计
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

          {/* 第一行：四个关键数字 */}
          <div className="stats-kpi">
            {/* 两个口径同时给：`plays` 是达标后才计的有效播放，`starts` 是点开次数。
                只显示其中一个都会让人误解——只显示点开显得「听了这么多」，
                只显示有效播放会让人以为「次数怎么突然变少了」。 */}
            <KpiCard
              icon={<Flame size={14} strokeWidth={2} />}
              label="今日已听"
              value={fmtDuration(stats.todaySeconds)}
              sub={`点开 ${stats.todayStartCount} 次 · 听完 ${stats.todayPlayCount} 次`}
            />
            <KpiCard
              icon={<Clock size={14} strokeWidth={2} />}
              label="累计收听"
              value={fmtDuration(stats.totalSeconds)}
              sub={`点开 ${stats.totalStartCount} 次 · 听完 ${stats.totalPlayCount} 次`}
            />
            <KpiCard
              icon={<CalendarDays size={14} strokeWidth={2} />}
              label="连续收听"
              value={`${digest.streakDays} 天`}
              sub={`累计覆盖 ${digest.activeDays} 天`}
            />
            <KpiCard
              icon={<Activity size={14} strokeWidth={2} />}
              label="日均收听"
              value={fmtDuration(digest.avgSecondsPerActiveDay)}
              sub={
                digest.firstDay
                  ? `自 ${digest.firstDay.slice(5).replace('-', '/')} 起记录`
                  : '还没有记录'
              }
            />
          </div>

          {/* 缓存横条紧跟 KPI：此前它排在页面最底部（三栏榜单之后），
              统计页扩到 600+ 行后要滚过所有榜单才看得到，用户以为功能被删了。
              缓存属于「占用/维护」类信息，和上面 4 个数字同层级，进页面就该看见。 */}
          <CacheCard />

          {/* 第二行：趋势 + 时段（并排，等高） */}
          <div className="stats-row stats-row-charts">
            <TrendChart daily={digest.daily} />
            <HourlyChart hourly={digest.hourly} peakHour={digest.hourlyPeakHour} />
          </div>

          {/* 第三行：今日焦点 + 24h×7d 时间地图 */}
          <div className="stats-row stats-row-focus">
            <TodaySpotlight
              song={stats.todaySong}
              cover={stats.todaySong ? coverOf(stats.todaySong) : undefined}
              todaySeconds={stats.todaySeconds}
              todayCount={stats.todayPlayCount}
              songCount={stats.topToday.length}
              onPlay={playEntry}
            />
            <ListeningMap data={map} />
          </div>

          {/* 第四行：三栏榜单 */}
          <div className="stats-columns">
            <section className="stats-col">
              <h2 className="stats-col-title">
                <Flame size={13} strokeWidth={2} />
                今日热门
              </h2>
              {stats.topToday.length === 0 ? (
                <p className="stats-empty">今天还没怎么听，去放几首吧～</p>
              ) : (
                stats.topToday.map((e, i) => (
                  <StatsRow
                    key={e.key}
                    entry={e}
                    rank={i + 1}
                    cover={coverOf(e)}
                    onPlay={() => playEntry(e)}
                  />
                ))
              )}
            </section>
            <section className="stats-col">
              <h2 className="stats-col-title">
                <BarChart3 size={13} strokeWidth={2} />
                总榜
              </h2>
              {stats.topAll.length === 0 ? (
                <p className="stats-empty">还没有收听记录</p>
              ) : (
                stats.topAll.map((e, i) => (
                  <StatsRow
                    key={e.key}
                    entry={e}
                    rank={i + 1}
                    cover={coverOf(e)}
                    onPlay={() => playEntry(e)}
                  />
                ))
              )}
            </section>
            <section className="stats-col">
              <h2 className="stats-col-title">
                <Mic2 size={13} strokeWidth={2} />
                歌手榜
              </h2>
              {digest.artists.length === 0 ? (
                <p className="stats-empty">还没有歌手数据</p>
              ) : (
                digest.artists.map((a, i) => <ArtistRow key={a.name} entry={a} rank={i + 1} />)
              )}
            </section>
          </div>

          {/* 第五行：账号面板已搬到设置页「账号与数据」，这里只留一个明确入口。
              不直接嵌 AccountPanel：那会让同一个面板在应用里出现两份。 */}
          <section className="stats-panel glass-soft">
            <header className="panel-head">
              <h2 className="panel-title">
                <Cloud size={14} strokeWidth={2} />
                账号与云同步
              </h2>
              <p className="panel-sub">登录、同步与偏好备份已移至设置页</p>
            </header>
            <div className="account-panel-body">
              <button type="button" className="account-btn primary" onClick={onOpenSettings}>
                <Settings2 size={14} strokeWidth={2} />
                打开设置
              </button>
            </div>
          </section>
        </div>
      </div>
    </section>
  )
}
