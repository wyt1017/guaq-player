import { Loader2, Play, RefreshCw, Sparkles } from 'lucide-react'
import { keyOf, usePlayer } from '../hooks/usePlayer'
import { useDailyRecommend } from '../hooks/useDailyRecommend'
import { isExploreSong } from '../lib/dailyRecommend'
import SongRow from './SongRow'

/**
 * 每日推荐页。
 *
 * 全部推荐逻辑在 lib 层（画像 / 曲风占比 / 重排），本页只做「展示 + 把画像摘要讲清楚」——
 * 日推最容易招人烦的一点是「凭什么推这些」，所以头部直接把依据摊开：
 * 曲风占比来自哪几个榜、命中了多少首、主力歌手是谁。
 */
export default function DailyPage() {
  const { favorites, toggleFavorite, addToQueue, loadAndPlay, playList } = usePlayer()
  const { status, snapshot, refreshing, error, refresh, reload } = useDailyRecommend(favorites)

  const songs = snapshot?.songs ?? []
  const cold = snapshot?.origin === 'cold'
  const profile = snapshot?.profile

  const liked = (song: (typeof songs)[number]) => favorites.some((f) => keyOf(f) === keyOf(song))
  const exploreCount = songs.filter((s) => snapshot && isExploreSong(snapshot, s)).length

  return (
    <section className="page daily-page">
      <div className="scroller">
        <div className="page-pad daily-pad">
          <header className="daily-head">
            <div className="daily-head-row">
              <h1 className="daily-head-title">
                <Sparkles size={18} strokeWidth={2} />
                每日推荐
              </h1>
              {snapshot && (
                <span className="daily-date">
                  {snapshot.day}
                  <i className="daily-batch">第 {snapshot.salt + 1} 批</i>
                </span>
              )}
              <div className="daily-head-actions">
                <button
                  type="button"
                  className="icon-btn ghost daily-shuffle"
                  title="换一批"
                  aria-label="换一批"
                  disabled={refreshing || status === 'loading'}
                  onClick={refresh}
                >
                  <RefreshCw
                    size={15}
                    strokeWidth={2}
                    className={refreshing ? 'daily-spin' : undefined}
                  />
                </button>
                <button
                  type="button"
                  className="icon-btn solid play-all"
                  title="播放全部"
                  aria-label={`播放今日推荐全部 ${songs.length} 首`}
                  disabled={songs.length === 0}
                  onClick={() => playList(songs)}
                >
                  <Play size={15} strokeWidth={2} fill="currentColor" />
                  <span>播放全部</span>
                </button>
              </div>
            </div>

            <p className="daily-sub">
              {cold ? (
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
              )}
            </p>

            {/* 来源构成 + 画像摘要：日推最容易招人烦的是「凭什么推这些」，
                所以把「每类各几首」「曲风占比来自哪些榜」「主力歌手是谁」都摊开。 */}
            {!cold && snapshot && (
              <div className="daily-chips">
                <span className="daily-chip similar" title="相似歌曲接口召回的同风格其他歌手">
                  <b>{snapshot.breakdown.similar}</b> 首同曲风新歌
                </span>
                {snapshot.breakdown.genre > 0 && (
                  <span className="daily-chip" title="来自你的曲风占比最高的官方榜">
                    <b>{snapshot.breakdown.genre}</b> 首曲风榜
                  </span>
                )}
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
          </header>

          {status === 'loading' && (
            <p className="search-empty">
              <Loader2 size={16} strokeWidth={2} className="search-spin" /> 正在生成今日推荐…
            </p>
          )}

          {status !== 'loading' && songs.length === 0 && !error && (
            <p className="search-empty">今天没有可推荐的歌曲，点右上角换一批试试</p>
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
              />
            </div>
          ))}
        </div>
      </div>
    </section>
  )
}
