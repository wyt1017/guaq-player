import { type RefObject, useEffect, useMemo, useRef, useState } from 'react'
import { Play, Search, SearchX, X } from 'lucide-react'
import { isNonVocalTitle, keyOf, normalizeTitle, SOURCE_LIST, usePlayer } from '../hooks/usePlayer'
import type { Song } from '../hooks/usePlayer'
import { filterSongsByKeyword } from '../lib/searchFilter'
import { filterRelevantSongs } from '../lib/searchRelevance'
import { useScrollMask } from '../hooks/useScrollMask'
import SongRow from './SongRow'
import ListSkeleton from './ListSkeleton'
import PageHeader from './ui/PageHeader'
import Notice from './ui/Notice'
import EmptyState from './ui/EmptyState'
import Button from './ui/Button'
import Chip from './ui/Chip'
import SearchBox from './ui/SearchBox'

type Status = 'idle' | 'loading' | 'done' | 'error'
type SourceFilter = 'all' | NonNullable<Song['source']>

const HISTORY_KEY = 'guaq:search-history'
const HISTORY_MAX = 12

/**
 * 搜索页的「离开再回来」状态缓存（仅本次进程内有效）。
 * 切到日推/队列再切回来时不必重新输入关键词、重新搜索；进程重启后回到空态。
 */
interface SearchCache {
  keyword: string
  /** 已提交的搜索词：相关性过滤只认它，输入框实时变化不影响旧结果 */
  submittedKeyword: string
  rawResults: Song[]
  filter: SourceFilter
  status: Status
  scrollTop: number
}
let searchCache: SearchCache | null = null

function readSearchCache(): SearchCache | null {
  if (!searchCache) return null
  // 离开时仍在搜索（没有在途请求可以恢复）：不能恢复成 loading，
  // 否则回来会看到一个永远转圈的页面。保留关键词，让用户按回车即可继续。
  if (searchCache.status === 'loading') {
    return { ...searchCache, status: 'idle', rawResults: [], scrollTop: 0 }
  }
  return searchCache
}

/** 平台中文名（筛选用），与 SongRow 的徽章文案保持一致口径 */
function filterLabel(f: SourceFilter): string {
  if (f === 'netease') return '网易云'
  if (f === 'tencent') return 'QQ 音乐'
  if (f === 'kugou') return '酷狗'
  return '全部'
}

function loadHistory(): string[] {
  try {
    const raw = localStorage.getItem(HISTORY_KEY)
    const arr = raw ? JSON.parse(raw) : []
    return Array.isArray(arr)
      ? arr.filter((x) => typeof x === 'string' && x.trim()).slice(0, HISTORY_MAX)
      : []
  } catch {
    return []
  }
}

/**
 * 按「归一化曲名 + 歌手」跨平台去重：同歌在各平台出现多次时只保留一份，
 * 并把各平台来源收集到 `sources` 上，列表不再出现一堆重复行。
 */
function dedupeSongs(songs: Song[]): Song[] {
  const byTitle = new Map<string, Song>()
  for (const s of songs) {
    const t = normalizeTitle(s.name)
    const artist = (s.artists ?? '')
      .split(/[,，、/&]/)
      .map((x) => x.replace(/\s+/g, '').toLowerCase())
      .filter(Boolean)
      .sort()
      .join(',')
    const titleKey = `${t}\u0000${artist}`
    const src = s.source ?? 'netease'
    const existing = byTitle.get(titleKey)
    if (!existing) {
      byTitle.set(titleKey, { ...s, sources: [{ id: s.id, source: src }] })
    } else {
      const list = existing.sources ?? [{ id: existing.id, source: existing.source ?? 'netease' }]
      const merged = list.some((x) => x.source === src)
        ? list
        : [...list, { id: s.id, source: src }]
      // 伴奏/纯器乐版不得顶掉演唱版（与旧逻辑一致，只在「老的没人声、新的有人声」时换血）
      if (isNonVocalTitle(existing.name) && !isNonVocalTitle(s.name)) {
        byTitle.set(titleKey, { ...s, cover: existing.cover || s.cover, sources: merged })
      } else {
        existing.sources = merged
        if (!existing.cover && s.cover) existing.cover = s.cover
      }
    }
  }
  return Array.from(byTitle.values())
}

/**
 * 轻量虚拟滚动：结果可能上百行，只渲染可视区 + 上下 overscan 缓冲。
 * ROW_STEP 必须等于真实步进：`.search-list` 无 gap，`.ui-song-row` 固定 58px。
 */
const ROW_STEP = 58
const OVERSCAN = 6
function useWindowed(items: Song[], scrollRef: RefObject<HTMLElement>, initialScrollTop = 0) {
  const [scrollTop, setScrollTop] = useState(0)
  const [viewport, setViewport] = useState(0)

  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const onScroll = () => setScrollTop(el.scrollTop)
    const ro = new ResizeObserver(() => setViewport(el.clientHeight))
    ro.observe(el)
    setViewport(el.clientHeight)
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      el.removeEventListener('scroll', onScroll)
      ro.disconnect()
    }
  }, [scrollRef])

  // 列表「换了一批」（切换平台筛选 / 换关键词）时把滚动位置归零。
  const listKey = items.length > 0 ? `${items.length}:${keyOf(items[0])}` : '0'
  const initialListKey = useRef(listKey)
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const top = listKey === initialListKey.current ? initialScrollTop : 0
    el.scrollTop = top
    setScrollTop(top)
  }, [listKey, scrollRef, initialScrollTop])

  if (items.length * ROW_STEP <= viewport || viewport === 0) {
    return { start: 0, end: items.length, padTop: 0, padBottom: 0, windowed: false }
  }
  const maxStart = Math.max(0, items.length - Math.ceil(viewport / ROW_STEP) - OVERSCAN)
  const start = Math.min(maxStart, Math.max(0, Math.floor(scrollTop / ROW_STEP) - OVERSCAN))
  const visible = Math.ceil(viewport / ROW_STEP) + OVERSCAN * 2
  const end = Math.min(items.length, start + visible)
  return {
    start,
    end,
    padTop: start * ROW_STEP,
    padBottom: (items.length - end) * ROW_STEP,
    windowed: true,
  }
}

/**
 * 搜索页：大搜索框（聚焦高亮）→ 平台筛选 chips → 结果计数 → 列表/空态。
 * 输入 → 回车/按钮触发 → 三平台并行搜索并去重合并，每项提供「收藏 / 歌单 / 下一首 / 播放」。
 */
export default function SearchPage() {
  const { searchSongs, playSong, playList, favorites, toggleFavorite } = usePlayer()
  const [keyword, setKeyword] = useState(() => readSearchCache()?.keyword ?? '')
  const [submittedKeyword, setSubmittedKeyword] = useState(
    () => readSearchCache()?.submittedKeyword ?? readSearchCache()?.keyword ?? '',
  )
  const [rawResults, setRawResults] = useState<Song[]>(() => readSearchCache()?.rawResults ?? [])
  const [status, setStatus] = useState<Status>(() => readSearchCache()?.status ?? 'idle')
  const [filter, setFilter] = useState<SourceFilter>(() => readSearchCache()?.filter ?? 'all')
  const [history, setHistory] = useState<string[]>(loadHistory)
  const seq = useRef(0)
  const initialScrollTop = useMemo(() => readSearchCache()?.scrollTop ?? 0, [])
  const scrollPos = useRef(initialScrollTop)
  const inputRef = useRef<HTMLInputElement>(null)

  // 去重合并后的结果（filter=all 用）；按平台过滤时从该集合里挑
  const merged = useMemo(() => dedupeSongs(rawResults), [rawResults])

  /**
   * 相关性过滤：上游搜索永不返回空（模糊匹配会返回大量无关曲目），
   * 必须按已提交搜索词过滤；输入框实时变化不会重滤旧结果。
   */
  const matched = useMemo(
    () => filterSongsByKeyword(merged, submittedKeyword),
    [merged, submittedKeyword],
  )

  const commitHistory = (kw: string) => {
    setHistory((prev) => {
      const next = [kw, ...prev.filter((h) => h !== kw)].slice(0, HISTORY_MAX)
      try {
        localStorage.setItem(HISTORY_KEY, JSON.stringify(next))
      } catch {
        /* 存储不可用时仅保留内存态 */
      }
      return next
    })
  }

  const removeHistory = (kw: string) => {
    setHistory((prev) => {
      const next = prev.filter((h) => h !== kw)
      try {
        localStorage.setItem(HISTORY_KEY, JSON.stringify(next))
      } catch {
        /* 同上 */
      }
      return next
    })
  }

  const clearHistory = () => {
    setHistory([])
    try {
      localStorage.removeItem(HISTORY_KEY)
    } catch {
      /* 同上 */
    }
  }

  /** 清空输入并回到空闲态（丢弃在途请求，展示搜索历史） */
  const clearInput = () => {
    seq.current++
    setKeyword('')
    setSubmittedKeyword('')
    setRawResults([])
    setFilter('all')
    setStatus('idle')
    inputRef.current?.focus()
  }

  // 手动搜索：点击「搜索」按钮或按回车触发；seq 只认最后一次请求
  const runSearch = (raw: string) => {
    const kw = raw.trim()
    if (!kw) return
    setKeyword(kw)
    setSubmittedKeyword(kw)
    setFilter('all')
    setStatus('loading')
    const my = ++seq.current
    let failed = 0
    Promise.all(
      SOURCE_LIST.map((s) =>
        searchSongs(kw, s).catch(() => {
          failed++
          return [] as Song[]
        }),
      ),
    )
      .then((batches) => {
        if (my !== seq.current) return
        if (failed === SOURCE_LIST.length) {
          setStatus('error')
          return
        }
        setRawResults(filterRelevantSongs(batches.flat(), kw))
        setStatus('done')
        commitHistory(kw)
      })
      .catch(() => {
        if (my !== seq.current) return
        setStatus('error')
      })
  }

  // 当前展示列表：先按相关性过滤，再按平台 filter 决定
  const results = useMemo(() => {
    if (filter === 'all') return matched
    return matched.filter((s) =>
      (s.sources ?? [{ source: s.source }]).some((x) => x.source === filter),
    )
  }, [matched, filter])

  // 各平台命中数（用于筛选 chips 角标；与展示列表一致，只统计匹配项）
  const counts = useMemo(() => {
    const c: Record<string, number> = { netease: 0, tencent: 0, kugou: 0 }
    for (const s of matched) {
      for (const x of s.sources ?? [{ source: s.source ?? 'netease' }]) {
        if (x.source) c[x.source] = (c[x.source] ?? 0) + 1
      }
    }
    return c
  }, [matched])

  // 搜索结果虚拟滚动：results 可能上百行，只挂载可视区
  const resultsRef = useRef<HTMLDivElement>(null)
  const { start, end, padTop, padBottom } = useWindowed(results, resultsRef, initialScrollTop)
  const { isScroll } = useScrollMask<HTMLDivElement>(
    `${results.length}|${status}|${filter}|${padTop > 0 ? 1 : 0}`,
    resultsRef,
  )

  // 每次状态变化都把当前快照写入模块缓存（进程内），供切回本页时恢复。
  useEffect(() => {
    searchCache = {
      keyword,
      submittedKeyword,
      rawResults,
      filter,
      status,
      scrollTop: scrollPos.current,
    }
  }, [keyword, submittedKeyword, rawResults, filter, status])

  // 卸载时补记最后一次滚动位置
  useEffect(() => {
    return () => {
      if (searchCache) searchCache.scrollTop = scrollPos.current
    }
  }, [])

  const showCount = status === 'done'
  const filterCount = (f: SourceFilter): number | undefined => {
    if (status !== 'done') return undefined
    return f === 'all' ? matched.length : (counts[f] ?? 0)
  }

  return (
    <section className="view-page search-view" aria-label="搜索">
      <PageHeader eyebrow="SEARCH" title="搜索" subtitle="跨平台搜索歌曲，点一下直接播放" />

      <SearchBox
        ref={inputRef}
        value={keyword}
        busy={status === 'loading'}
        placeholder="搜索歌曲、歌手"
        onChange={(v) => {
          setKeyword(v)
          if (!v.trim()) {
            seq.current++
            setSubmittedKeyword('')
            setRawResults([])
            setFilter('all')
            setStatus('idle')
          }
        }}
        onSubmit={() => runSearch(keyword)}
        onClear={clearInput}
      />

      <div className="search-toolbar">
        <div className="chips" role="group" aria-label="按平台筛选">
          <Chip
            active={filter === 'all'}
            count={filterCount('all')}
            onClick={() => setFilter('all')}
          >
            全部
          </Chip>
          {SOURCE_LIST.map((src) => (
            <Chip
              key={src}
              active={filter === src}
              count={filterCount(src)}
              onClick={() => setFilter(src)}
            >
              {filterLabel(src)}
            </Chip>
          ))}
        </div>
        {showCount && results.length > 0 && (
          <Button
            variant="primary"
            size="sm"
            icon={<Play size={14} strokeWidth={2} fill="currentColor" />}
            title={`播放当前列表全部 ${results.length} 首`}
            aria-label={`播放当前列表全部 ${results.length} 首`}
            onClick={() => playList(results)}
          >
            播放全部
          </Button>
        )}
      </div>

      <div className="search-meta">
        <span>
          {showCount ? (
            filter === 'all' ? (
              <>
                找到 <b>{matched.length}</b> 首相关歌曲
                {submittedKeyword.trim() ? ` · 关键词「${submittedKeyword.trim()}」` : ''}
              </>
            ) : (
              <>
                <b>{filterLabel(filter)}</b> {results.length} 首 / 全部 {matched.length} 首
              </>
            )
          ) : status === 'loading' ? (
            '正在跨平台搜索…'
          ) : (
            '支持歌曲名与歌手，跨网易云 / QQ 音乐 / 酷狗'
          )}
        </span>
        <span className="search-meta-sub">
          {showCount
            ? `各平台覆盖：${counts.netease} 网易云 · ${counts.tencent} QQ · ${counts.kugou} 酷狗`
            : '点击任意歌曲立即播放'}
        </span>
      </div>

      {status === 'idle' && history.length > 0 && (
        <div className="search-history">
          <div className="sh-head">
            <span>搜索历史</span>
            <button type="button" className="sh-clear" onClick={clearHistory}>
              清空
            </button>
          </div>
          <div className="sh-chips">
            {history.map((h) => (
              <span key={h} className="sh-chip">
                <button
                  type="button"
                  className="sh-term"
                  onClick={() => runSearch(h)}
                  title={`搜索「${h}」`}
                >
                  {h}
                </button>
                <button
                  type="button"
                  className="sh-del"
                  aria-label={`删除历史「${h}」`}
                  onClick={() => removeHistory(h)}
                >
                  <X size={11} strokeWidth={2.2} aria-hidden="true" />
                </button>
              </span>
            ))}
          </div>
        </div>
      )}

      <div
        className={`song-list search-list${isScroll ? ' is-scroll' : ''}`}
        ref={resultsRef}
        onScroll={(e) => {
          scrollPos.current = e.currentTarget.scrollTop
          if (searchCache) searchCache.scrollTop = scrollPos.current
        }}
      >
        {status === 'loading' && <ListSkeleton rows={7} label="正在搜索…" />}

        {status === 'error' && (
          <Notice
            tone="error"
            className="search-notice"
            action={
              <Button size="sm" variant="secondary" onClick={() => runSearch(keyword)}>
                重试
              </Button>
            }
          >
            搜索失败，检查网络后重试
          </Notice>
        )}

        {/* 空结果分两种：整体无结果 vs 只是当前平台没收录；各给可点的下一步 */}
        {status === 'done' && results.length === 0 && (
          <EmptyState
            icon={<SearchX size={34} strokeWidth={1.7} />}
            title={
              filter === 'all'
                ? `没找到「${submittedKeyword.trim() || keyword.trim()}」相关的歌曲`
                : `${filterLabel(filter)}没有收录「${submittedKeyword.trim() || keyword.trim()}」`
            }
            desc={filter === 'all' ? '换个关键词，或去其他平台看看' : '其他平台可能有这首歌'}
            action={
              filter === 'all' ? (
                <Button size="sm" variant="secondary" onClick={clearInput}>
                  换个关键词
                </Button>
              ) : (
                <Button size="sm" variant="secondary" onClick={() => setFilter('all')}>
                  查看全部平台
                </Button>
              )
            }
          />
        )}

        {status === 'idle' && (
          <EmptyState
            icon={<Search size={34} strokeWidth={1.7} />}
            title={keyword.trim() ? '按回车或点「搜索」继续' : '输入关键词开始搜索'}
            desc="支持歌曲名与歌手，跨网易云 / QQ 音乐 / 酷狗"
          />
        )}

        {/* 只在「已完成」时渲染结果行：加载/失败期间不能把旧结果继续排在下面 */}
        {status === 'done' && (
          <>
            {padTop > 0 && (
              <div className="vs-spacer" style={{ height: padTop }} aria-hidden="true" />
            )}
            {results.slice(start, end).map((s, i) => (
              <SongRow
                key={`${s.id}-${start + i}`}
                song={s}
                index={start + i + 1}
                liked={favorites.some((f) => keyOf(f) === keyOf(s))}
                onToggleLike={(song) => toggleFavorite(song)}
                onPlay={(song) => playSong(song)}
              />
            ))}
            {padBottom > 0 && (
              <div className="vs-spacer" style={{ height: padBottom }} aria-hidden="true" />
            )}
          </>
        )}
      </div>
    </section>
  )
}
