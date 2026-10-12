import { useRef, useState } from 'react'
import { Loader2, Search, X } from 'lucide-react'
import { keyOf, SOURCE_LIST, usePlayer } from '../hooks/usePlayer'
import type { Song } from '../hooks/usePlayer'
import SongRow from './SongRow'

type Status = 'idle' | 'loading' | 'done' | 'error'

const HISTORY_KEY = 'guaq:search-history'
const HISTORY_MAX = 12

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

/** 搜索页：输入 → 回车/按钮触发 → 三平台并行搜索并交叉合并结果，每项提供「收藏 / 歌单 / 入队 / 播放」 */
export default function SearchPage() {
  const { searchSongs, addToQueue, loadAndPlay, favorites, toggleFavorite } = usePlayer()
  const [keyword, setKeyword] = useState('')
  const [results, setResults] = useState<Song[]>([])
  const [status, setStatus] = useState<Status>('idle')
  // 搜索历史：最新在前、去重、上限 HISTORY_MAX，持久化 localStorage
  const [history, setHistory] = useState<string[]>(loadHistory)
  // 只认最后一次请求的结果，避免慢返回的旧结果覆盖新结果
  const seq = useRef(0)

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
        // 逐平台轮流交叉，避免「网易云一堆、QQ音乐一堆、酷狗一堆」的堆叠观感
        const interleaved: Song[] = []
        const idx = batches.map(() => 0)
        let remaining = batches.reduce((n, b) => n + b.length, 0)
        let cursor = 0
        while (remaining > 0) {
          let took = false
          for (let t = 0; t < batches.length; t++) {
            const i = (cursor + t) % batches.length
            if (idx[i] < batches[i].length) {
              interleaved.push(batches[i][idx[i]++])
              remaining--
              took = true
            }
          }
          if (!took) break
          cursor = (cursor + 1) % batches.length
        }
        setResults(interleaved)
        setStatus('done')
        commitHistory(kw)
      })
      .catch(() => {
        if (my !== seq.current) return
        setStatus('error')
      })
  }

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
              setResults([])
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

      {status === 'done' && results.length > 0 && (
        <p className="search-count">本次共搜出 {results.length} 个结果</p>
      )}

      <div className="search-results">
        {status === 'error' && <p className="search-empty">搜索失败，检查网络后重试</p>}
        {status === 'done' && results.length === 0 && (
          <p className="search-empty">没找到「{keyword.trim()}」相关的歌曲</p>
        )}
        {status === 'idle' && <p className="search-empty">输入关键词开始搜索</p>}

        {results.map((s, i) => (
          <SongRow
            key={`${s.id}-${i}`}
            song={s}
            liked={favorites.some((f) => keyOf(f) === keyOf(s))}
            onToggleLike={(song) => toggleFavorite(song)}
            onEnqueue={addToQueue}
            onPlay={(song) => loadAndPlay(song)}
          />
        ))}
      </div>
    </section>
  )
}
