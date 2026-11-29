import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Loader2, Play, RefreshCw, Sparkles } from 'lucide-react'
import { keyOf, usePlayer } from '../hooks/usePlayer'
import type { Song } from '../hooks/usePlayer'
import { useDailyRecommend } from '../hooks/useDailyRecommend'
import { isExploreSong } from '../lib/dailyRecommend'
import { addDislike } from '../lib/dailyDislikes'
import { titleArtistKey } from '../lib/recommend'
import SongRow from './SongRow'
import PageHeader from './ui/PageHeader'
import Button from './ui/Button'
import IconButton from './ui/IconButton'
import EmptyState from './ui/EmptyState'

/**
 * 每日推荐页。
 *
 * 全部推荐逻辑在 lib 层（画像 / 曲风占比 / 重排），本页只做「展示 + 把画像摘要讲清楚」——
 * 日推最容易招人烦的一点是「凭什么推这些」，所以头部直接把依据摊开：
 * 曲风占比来自哪几个榜、命中了多少首、主力歌手是谁。
 */
export default function DailyPage() {
  const { favorites, toggleFavorite, addToQueue, loadAndPlay, playList } = usePlayer()
  const { status, snapshot, refreshing, error, refresh, reload, swapNotice } =
    useDailyRecommend(favorites)

  // 本批次内被点过「不喜欢」的歌（titleArtistKey 集合）——立即从列表移除，给用户即时反馈。
  // 负反馈本身已写入 localStorage（跨批次生效），这里只是 UI 层的临时过滤。
  const [dislikedKeys, setDislikedKeys] = useState<Set<string>>(new Set())
  const [dislikeNotice, setDislikeNotice] = useState(false)
  /** 提示的自动消失定时器：连点时要重置，卸载时要清（否则是在已卸载组件上 setState） */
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
    // 提示 3 秒后自动消失。连点两首时重置计时——否则第一个定时器会把
    // 第二次的提示提前掐掉，看起来像「点了没反应」。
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
  const profile = snapshot?.profile

  const liked = (song: (typeof songs)[number]) => favorites.some((f) => keyOf(f) === keyOf(song))
  const exploreCount = songs.filter((s) => snapshot && isExploreSong(snapshot, s)).length

  return (
    <section className="page daily-page">
      <div className="scroller">
        <div className="page-pad daily-pad">
          <PageHeader
            icon={<Sparkles size={18} strokeWidth={2} />}
            title="每日推荐"
            meta={
              snapshot ? (
                <span className="daily-date">
                  {snapshot.day}
                  <i className="daily-batch">第 {snapshot.salt + 1} 批</i>
                </span>
              ) : undefined
            }
            actions={
              <>
                <IconButton
                  label="换一批"
                  disabled={refreshing || status === 'loading'}
                  onClick={refresh}
                >
                  <RefreshCw
                    size={15}
                    strokeWidth={2}
                    className={refreshing ? 'daily-spin' : undefined}
                  />
                </IconButton>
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
            subtitle={
              cold ? (
                <>收听记录还不够，今天先从榜单里挑一批 · 多听几天就会换成你的口味</>
              ) : (
                <>
                  按你最近 7 天的收听找相似曲风
                  {profile && (profile.seeds?.length ?? 0) > 0 && (
                    <>
                      {' '}
                      · 因为你在听 <b>《{profile.seeds.slice(0, 2).join('》《')}》</b>
                    </>
                  )}
                </>
              )
            }
          />

          {/* 来源构成 + 画像摘要：日推最容易招人烦的是「凭什么推这些」，
              所以把「每类各几首」「曲风占比来自哪些榜」「主力歌手是谁」都摊开。 */}
          {!cold && snapshot && (
            <div className="daily-chips">
              <span className="daily-chip similar" title="相似歌曲接口召回的同风格其他歌手">
                <b>{snapshot.breakdown.similar}</b> 首同曲风新歌
              </span>
              {snapshot.breakdown.genre > 0 && (
                <span className="daily-chip" title="曲风位：网易曲风榜为主，酷狗免费曲补充">
                  <b>{snapshot.breakdown.genre}</b> 首曲风
                </span>
              )}
              {/* 只有真有酷狗曲目入选时才挂标签：标签是从酷狗挑的，但那一批可能全是
                  会员曲被过滤光——这时挂出来就是假的「因为你在听华语流行」。 */}
              {(snapshot.kgUsed ?? 0) > 0 &&
                profile?.kgTags?.map((t) => (
                  <span key={t} className="daily-chip genre" title={`酷狗风格日推：${t}`}>
                    {t}
                  </span>
                ))}
              {snapshot.breakdown.familiar > 0 && (
                <span className="daily-chip" title="你常听的歌手，仅保底 2 首">
                  <b>{snapshot.breakdown.familiar}</b> 首常听
                </span>
              )}
              {exploreCount > 0 && (
                <span className="daily-chip" title="热歌/飙升榜，用来探出画像之外的东西">
                  <b>{exploreCount}</b> 首榜单探索
                </span>
              )}
              {profile?.genres.map((g) => (
                <span key={g.label} className="daily-chip genre" title={`命中 ${g.hits} 首`}>
                  {g.label}
                  <i>{Math.round(g.aff * 100)}%</i>
                </span>
              ))}
              {profile?.artists.slice(0, 3).map((a) => (
                <span key={a.name} className="daily-chip dim">
                  {a.name}
                </span>
              ))}
            </div>
          )}

          {error && (
            <p className="daily-error" role="status" aria-live="polite">
              {error}
              <button type="button" className="daily-retry" onClick={reload}>
                重试
              </button>
            </p>
          )}

          {/* 负反馈成功提示：点了「不喜欢」后临时出现 3 秒 */}
          {dislikeNotice && (
            <p className="daily-dislike-notice" role="status" aria-live="polite">
              已减少此类推荐，下次日推会避开这首歌
            </p>
          )}

          {/* 换歌提示：某首取不到源，已用替补顶上（4 秒自动消失）。
              用中性色而不是错误红：批次本身是好的，这是系统在自我修复。 */}
          {swapNotice && (
            <p
              className="daily-dislike-notice daily-swap-notice"
              role="status"
              aria-live="polite"
            >
              {swapNotice}
            </p>
          )}

          {status === 'loading' && (
            <p className="search-empty">
              <Loader2 size={16} strokeWidth={2} className="search-spin" /> 正在生成今日推荐…
            </p>
          )}

          {status !== 'loading' && songs.length === 0 && !error && (
            <EmptyState
              icon={<Sparkles size={22} strokeWidth={2} />}
              title="今天没有可推荐的歌曲"
              desc="点右上角「换一批」再试试，或者先去听几首喜欢的歌，推荐会更准"
              action={
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={refreshing}
                  onClick={refresh}
                >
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
                rank={i + 1}
                tag={snapshot && isExploreSong(snapshot, s) ? '探索' : undefined}
                liked={liked(s)}
                onToggleLike={toggleFavorite}
                onEnqueue={addToQueue}
                onPlay={(song) => loadAndPlay(song, songs, true)}
                onDislike={handleDislike}
              />
            </div>
          ))}
        </div>
      </div>
    </section>
  )
}
