import { type RefObject, useEffect, useMemo, useRef, useState } from 'react'
import { Loader2, Search, X } from 'lucide-react'
import { keyOf, normalizeTitle, SOURCE_LIST, usePlayer } from '../hooks/usePlayer'
import type { Song } from '../hooks/usePlayer'
import SongRow from './SongRow'

type Status = 'idle' | 'loading' | 'done' | 'error'
type SourceFilter = 'all' | Song['source']

const HISTORY_KEY = 'guaq:search-history'
const HISTORY_MAX = 12

/** 平台中文名（筛选用），与 SongRow 的徽章文案保持一致口径 */
function filterLabel(f: SourceFilter): string {
  if (f === 'netease') return '网易云'
  if (f === 'tencent') return 'QQ音乐'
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

/** 按「归一化曲名 + 歌手」跨平台去重：同歌在各平台出现多次时只保留一份，
 *  并把各平台来源收集到 `sources` 上，列表不再出现一堆重复行。
 *
 *  重要：`sources` 只保留**每个平台一条**（该平台的一个代表 id）。
 *  同一平台对同一首歌常返回多条（不同 id 的翻唱/现场/伴奏），若全都塞进
 *  `sources`，它就不再是「这首歌在哪些平台有」，而变成「上游返回了多少条」，
 *  既让来源徽章的「N平台」虚高，也会让平台角标数字与实际列表条数对不上。
 */
function dedupeSongs(songs: Song[]): Song[] {
  const byTitle = new Map<string, Song>()
  for (const s of songs) {
    const t = normalizeTitle(s.name)
    // 歌手：拆成集合后**排序**再拼，消除「李玟,周杰伦」与「周杰伦,李玟」这类
    // 仅顺序不同的写法（实测同一首《刀马旦》因此被拆成两行）。
    const artist = (s.artists ?? '')
      .split(/[,，、/&]/)
      .map((x) => x.replace(/\s+/g, '').toLowerCase())
      .filter(Boolean)
      .sort()
      .join(',')
    // 主键同时含歌手：不同歌手的同名歌不能合并（如各种《默》翻唱）
    const titleKey = `${t}\u0000${artist}`
    const src = s.source ?? 'netease'
    const existing = byTitle.get(titleKey)
    if (!existing) {
      byTitle.set(titleKey, { ...s, sources: [{ id: s.id, source: src }] })
    } else {
      const list = existing.sources ?? [{ id: existing.id, source: existing.source ?? 'netease' }]
      // 每个平台只记一条：已有该平台就不再追加
      if (!list.some((x) => x.source === src)) {
        existing.sources = [...list, { id: s.id, source: src }]
      }
      // 优先保留带封面的版本，列表更整齐
      if (!existing.cover && s.cover) existing.cover = s.cover
    }
  }
  return Array.from(byTitle.values())
}

/**
 * 轻量虚拟滚动：结果可能上百行，全部挂载会拖慢首屏与滚动。
 * 只渲染可视区 + 上下 overscan 缓冲，用顶部/底部占位撑出真实滚动高度。
 * 结果少于一屏时直接全量渲染，避免无意义占位。
 *
 * ROW_STEP 必须取「真实步进」而非行高：`.search-results` 是 flex 列且 `gap:2px`，
 * 相邻行间距 = 行高 + gap。实测行高 56px、gap 2px → 步进 58px。
 * 若按 56 计算，每行累积 2px 误差，几十行后可视窗口会整体偏移、甚至滚不到末尾。
 */
const ROW_STEP = 58
const OVERSCAN = 6
function useWindowed(items: Song[], scrollRef: RefObject<HTMLElement>) {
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
  // 否则残留的 scrollTop 会算出一个超出新列表长度的 start，
  // 导致只渲染出末尾一小截、且没有占位——表现为「角标写 50 条，却只看到 20 条」。
  // 用首元素主键做身份标识：同一批结果重排不会触发，真正换列表才归零。
  const listKey = items.length > 0 ? `${items.length}:${keyOf(items[0])}` : '0'
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    el.scrollTop = 0
    setScrollTop(0)
  }, [listKey, scrollRef])

  if (items.length * ROW_STEP <= viewport || viewport === 0) {
    return { start: 0, end: items.length, padTop: 0, padBottom: 0, windowed: false }
  }
  // 上限必须夹到「最后满屏的起点」：scrollTop 在列表变短的那一帧可能仍是旧值，
  // 不夹会让 start 越界、渲染出空窗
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

/** 搜索页：输入 → 回车/按钮触发 → 三平台并行搜索并去重合并，每项提供「收藏 / 歌单 / 入队 / 播放」 */
export default function SearchPage() {
  const { searchSongs, addToQueue, loadAndPlay, favorites, toggleFavorite } = usePlayer()
  const [keyword, setKeyword] = useState('')
  const [rawResults, setRawResults] = useState<Song[]>([])
  const [status, setStatus] = useState<Status>('idle')
  // 平台筛选：默认「全部」展示去重合并结果；切到单平台时回退该平台原始结果
  const [filter, setFilter] = useState<SourceFilter>('all')
  // 搜索历史：最新在前、去重、上限 HISTORY_MAX，持久化 localStorage
  const [history, setHistory] = useState<string[]>(loadHistory)
  // 只认最后一次请求的结果，避免慢返回的旧结果覆盖新结果
  const seq = useRef(0)

  // 去重合并后的结果（filter=all 用）；按平台过滤时从该集合里挑
  const merged = useMemo(() => dedupeSongs(rawResults), [rawResults])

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

  // 手动搜索：点击「搜索」按钮或按回车触发；seq 只认最后一次请求，防慢返回覆盖
  const runSearch = (raw: string) => {
    const kw = raw.trim()
    if (!kw) return
    setKeyword(kw)
    setFilter('all')
    setStatus('loading')
    const my = ++seq.current
    // 任一平台搜索失败只丢弃该平台的结果，不拖垮整体，其余平台照常展示；
    // 三个平台全失败说明是网络/上游异常，按「搜索失败」提示而非「没找到相关歌曲」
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
        setRawResults(batches.flat())
        setStatus('done')
        commitHistory(kw)
      })
      .catch(() => {
        if (my !== seq.current) return
        setStatus('error')
      })
  }

  // 当前展示列表：按 filter 决定
  const results = useMemo(() => {
    if (filter === 'all') return merged
    return merged.filter((s) =>
      (s.sources ?? [{ source: s.source }]).some((x) => x.source === filter),
    )
  }, [merged, filter])

  // 各平台命中数（用于筛选 tab 角标）
  const counts = useMemo(() => {
    const c: Record<string, number> = { netease: 0, tencent: 0, kugou: 0 }
    for (const s of merged) {
      for (const x of s.sources ?? [{ source: s.source ?? 'netease' }]) {
        if (x.source) c[x.source] = (c[x.source] ?? 0) + 1
      }
    }
    return c
  }, [merged])

  // 搜索结果虚拟滚动：results 可能上百行，只挂载可视区，滚动更顺、首屏更快
  const resultsRef = useRef<HTMLDivElement>(null)
  const { start, end, padTop, padBottom } = useWindowed(results, resultsRef)

  return (
    <section className="search-page">
      <div className="search-box glass">
        <Search size={17} strokeWidth={2} aria-hidden="true" />
        <input
          className="search-input"
          value={keyword}
          onChange={(e) => {
            const v = e.target.value
            setKeyword(v)
            // 清空输入时回到空闲态并丢弃在途请求，展示搜索历史
            if (!v.trim()) {
              seq.current++
              setRawResults([])
              setFilter('all')
              setStatus('idle')
            }
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') runSearch(keyword)
          }}
          placeholder="搜索歌曲、歌手"
          aria-label="搜索歌曲"
        />
        {status === 'loading' && (
          <Loader2 size={16} strokeWidth={2} className="search-spin" aria-hidden="true" />
        )}
        <button
          type="button"
          className="search-go"
          disabled={!keyword.trim() || status === 'loading'}
          onClick={() => runSearch(keyword)}
        >
          搜索
        </button>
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

      {status === 'done' && (
        <div className="search-filterbar">
          <div className="sf-tabs" role="tablist" aria-label="按平台筛选">
            <button
              type="button"
              role="tab"
              aria-selected={filter === 'all'}
              className={`sf-tab${filter === 'all' ? ' on' : ''}`}
              onClick={() => setFilter('all')}
            >
              全部
              <span className="sf-count">{merged.length}</span>
            </button>
            {SOURCE_LIST.map((src) => (
              <button
                key={src}
                type="button"
                role="tab"
                aria-selected={filter === src}
                className={`sf-tab${filter === src ? ' on' : ''}`}
                onClick={() => setFilter(src)}
              >
                {filterLabel(src)}
                <span className="sf-count">{counts[src] ?? 0}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {status === 'done' && results.length > 0 && (
        <p className="search-count">
          {filter === 'all'
            ? `共 ${merged.length} 首`
            : `${filterLabel(filter)} ${results.length} 首 / 全部 ${merged.length} 首`}
          {/* 各平台覆盖数：一首歌可能同时在多个平台，故三项之和会大于总数，
              文案写成「覆盖」而非分项拆解，避免读成 20+50+30≠72 的算术错误 */}
          <span className="search-count-sub">
            各平台覆盖：{counts.netease} 网易云 · {counts.tencent} QQ · {counts.kugou} 酷狗
          </span>
        </p>
      )}

      <div className="search-results" ref={resultsRef}>
        {status === 'error' && <p className="search-empty">搜索失败，检查网络后重试</p>}
        {/* 空结果分两种：整体无结果 vs 只是当前平台没收录。
            后者若也说「没找到该歌曲」会让人误判这首歌不存在——其他平台其实有。 */}
        {status === 'done' && results.length === 0 && (
          <p className="search-empty">
            {filter === 'all'
              ? `没找到「${keyword.trim()}」相关的歌曲`
              : `${filterLabel(filter)}没有收录「${keyword.trim()}」，试试切换到「全部」或其他平台`}
          </p>
        )}
        {status === 'idle' && <p className="search-empty">输入关键词开始搜索</p>}

        {/* 虚拟滚动占位。必须加 .vs-spacer（flex:none）：
            .search-results 是 flex 列，裸 div 默认 flex-shrink:1，会被压成 0 高，
            总滚动高度随之塌缩 → 只能滚到前二十来条，后面的条目永远看不到。 */}
        {padTop > 0 && <div className="vs-spacer" style={{ height: padTop }} aria-hidden="true" />}
        {results.slice(start, end).map((s, i) => (
          <SongRow
            key={`${s.id}-${start + i}`}
            song={s}
            liked={favorites.some((f) => keyOf(f) === keyOf(s))}
            onToggleLike={(song) => toggleFavorite(song)}
            onEnqueue={addToQueue}
            onPlay={(song) => loadAndPlay(song, undefined, true)}
          />
        ))}
        {padBottom > 0 && (
          <div className="vs-spacer" style={{ height: padBottom }} aria-hidden="true" />
        )}
      </div>
    </section>
  )
}
