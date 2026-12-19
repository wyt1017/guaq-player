import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Loader2, Play, RefreshCw, Sparkles } from 'lucide-react'
import { keyOf, usePlayer } from '../hooks/usePlayer'
import type { Song } from '../hooks/usePlayer'
import { useDailyRecommend } from '../hooks/useDailyRecommend'
import { isExploreSong } from '../lib/dailyRecommend'
import type { DailySnapshot } from '../lib/dailyRecommend'
import { addDislike } from '../lib/dailyDislikes'
import { titleArtistKey } from '../lib/recommend'
import { localDayKey } from '../lib/playStats'
import { useScrollMask } from '../hooks/useScrollMask'
import SongRow from './SongRow'
import PageHeader from './ui/PageHeader'
import Button from './ui/Button'
import EmptyState from './ui/EmptyState'
import Notice from './ui/Notice'

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

/** 日期块：优先展示当日批次日期，未生成时退回本地今天 */
function dateParts(day?: string): { num: string; label: string } {
  const d = day ? new Date(`${day}T00:00:00`) : new Date()
  const safe = Number.isNaN(d.getTime()) ? new Date() : d
  return {
    num: String(safe.getDate()).padStart(2, '0'),
    label: `${safe.getMonth() + 1} 月 · ${WEEKDAYS[safe.getDay()]}`,
  }
}

/**
 * 日推行内标签（熟悉 / 相似 / 曲风 / 探索）。
 *
 * 全部从快照已有字段推导，**不新增快照字段、不改推荐策略**：
 *  - 探索：`exploreKeys` 精确命中（冷启动时该数组为空，整批都是榜单，不贴标）；
 *  - 熟悉：歌手命中画像主力歌手（profile.artists）；
 *  - 曲风：酷狗风格日推入选的曲目（kgUsed > 0 且 source=kugou）；
 *  - 相似：有画像时的其余曲目。
 */
function dailyTags(snapshot: DailySnapshot, song: Song): string[] {
  if (isExploreSong(snapshot, song)) return ['探索']
  if (snapshot.origin !== 'personalized') return []
  const names = song.artists
    .split(/[/&、,，]/)
    .map((x) => x.replace(/\s+/g, ''))
    .filter(Boolean)
  const familiar = snapshot.profile.artists.some((a) => {
    const n = a.name.replace(/\s+/g, '')
    return names.some((x) => x.includes(n) || n.includes(x))
  })
  if (familiar) return ['熟悉']
  if ((snapshot.kgUsed ?? 0) > 0 && song.source === 'kugou') return ['曲风']
  return ['相似']
}

/**
 * 每日推荐页：顶部渐变横幅（日期块 + 今日文案 + 今日已生成标签），
 * 下方列表区自身滚动，页面本身不产生整页滚动。
 *
 * 推荐策略、缓存与换歌自愈全部留在 lib / hook 层；本页只做展示与既有交互
 * （换一批、播放全部、单曲播放、收藏、不喜欢、下一首播放、歌单）。
 */
export default function DailyPage() {
  const { favorites, toggleFavorite, loadAndPlay, playList } = usePlayer()
  const { status, snapshot, refreshing, error, refresh, reload, swapNotice } =
    useDailyRecommend(favorites)

  // 本批次内被点过「不喜欢」的歌（titleArtistKey 集合）——立即从列表移除，给用户即时反馈。
  const [dislikedKeys, setDislikedKeys] = useState<Set<string>>(new Set())
  const [dislikeNotice, setDislikeNotice] = useState(false)
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(
    () => () => {
      if (noticeTimer.current) clearTimeout(noticeTimer.current)
    },
    [],
  )

  const handleDislike = useCallback((song: Song) => {
    addDislike(song)
    const key = titleArtistKey(song.name, song.artists)
    setDislikedKeys((prev) => new Set(prev).add(key))
    setDislikeNotice(true)
    if (noticeTimer.current) clearTimeout(noticeTimer.current)
    noticeTimer.current = setTimeout(() => {
      noticeTimer.current = null
      setDislikeNotice(false)
    }, 3000)
  }, [])

  // 过滤掉被点过不喜欢的歌
  const songs = useMemo(
    () =>
      (snapshot?.songs ?? []).filter((s) => !dislikedKeys.has(titleArtistKey(s.name, s.artists))),
    [snapshot, dislikedKeys],
  )
  const cold = snapshot?.origin === 'cold'
  const liked = (song: Song) => favorites.some((f) => keyOf(f) === keyOf(song))

  const { ref: listRef, isScroll } = useScrollMask<HTMLDivElement>(
    `${songs.length}|${status}|${snapshot?.salt ?? -1}|${dislikeNotice}|${swapNotice ? 1 : 0}`,
  )

  const date = dateParts(snapshot?.day)
  const generatedToday = !!snapshot && snapshot.day === localDayKey()
  const heroTitle = snapshot
    ? `今天的 ${songs.length} 首，已经为你排好`
    : status === 'loading'
      ? '正在为你准备今天的推荐'
      : '今天的推荐还没生成'

  return (
    <section className="view-page daily-view" aria-label="每日推荐">
      <PageHeader
        eyebrow="DAILY MIX"
        title="每日推荐"
        subtitle="根据你最近的听歌习惯，每天 0 点更新"
        actions={
          <>
            <Button
              size="sm"
              variant="secondary"
              icon={
                <RefreshCw
                  size={15}
                  strokeWidth={2}
                  className={refreshing ? 'daily-spin' : undefined}
                />
              }
              disabled={refreshing || status === 'loading'}
              onClick={refresh}
            >
              换一批
            </Button>
            <Button
              variant="primary"
              size="sm"
              icon={<Play size={15} strokeWidth={2} fill="currentColor" />}
              aria-label={`播放今日推荐全部 ${songs.length} 首`}
              disabled={songs.length === 0}
              onClick={() => playList(songs)}
            >
              播放全部
            </Button>
          </>
        }
      />

      <div className="daily-hero">
        <div className="date-block" aria-hidden="true">
          <span className="date-num">{date.num}</span>
          <span className="date-month">{date.label}</span>
        </div>
        <div className="daily-hero-text">
          <span className="daily-hero-title">{heroTitle}</span>
          <span className="daily-hero-desc">
            {cold
              ? '收听记录还不够，今天先从榜单里挑一批 · 多听几天就会换成你的口味'
              : '按你最近 7 天的收听习惯整理，按完播与收藏重新排序'}
          </span>
        </div>
        <div className="daily-hero-actions">
          <span className="ui-pill accent">
            {generatedToday ? '今日已生成' : snapshot ? `第 ${snapshot.salt + 1} 批` : '等待生成'}
          </span>
        </div>
      </div>

      {error && (
        <Notice
          tone="error"
          className="daily-error"
          action={
            <Button size="sm" variant="secondary" onClick={reload}>
              重试
            </Button>
          }
        >
          {error}
        </Notice>
      )}

      {dislikeNotice && (
        <Notice tone="success" className="daily-notice-anim">
          已减少此类推荐，下次日推会避开这首歌
        </Notice>
      )}

      {swapNotice && (
        <Notice tone="info" className="daily-notice-anim">
          {swapNotice}
        </Notice>
      )}

      <div className="section-label">
        <span>为你挑选</span>
        <small>
          共 {songs.length} 首{refreshing ? ' · 正在换一批…' : ''}
        </small>
      </div>

      <div className={`song-list daily-list${isScroll ? ' is-scroll' : ''}`} ref={listRef}>
        {status === 'loading' && songs.length === 0 && (
          <div className="daily-loading" role="status" aria-live="polite">
            <Loader2 size={18} strokeWidth={2} className="daily-spin" aria-hidden="true" />
            <span>正在生成今日推荐…</span>
          </div>
        )}

        {status !== 'loading' && songs.length === 0 && !error && (
          <EmptyState
            icon={<Sparkles size={30} strokeWidth={1.8} />}
            title="今天没有可推荐的歌曲"
            desc="点右上角「换一批」再试试，或者先去听几首喜欢的歌，推荐会更准"
            action={
              <Button size="sm" variant="secondary" disabled={refreshing} onClick={refresh}>
                换一批
              </Button>
            }
          />
        )}

        {songs.map((s, i) => (
          <div
            key={`${s.source ?? 'netease'}:${s.id}`}
            className={refreshing ? 'daily-row busy' : 'daily-row'}
          >
            <SongRow
              song={s}
              index={i + 1}
              tags={snapshot ? dailyTags(snapshot, s) : []}
              liked={liked(s)}
              onToggleLike={toggleFavorite}
              onPlay={(song) => loadAndPlay(song, songs, true)}
              onDislike={handleDislike}
            />
          </div>
        ))}
      </div>
    </section>
  )
}
