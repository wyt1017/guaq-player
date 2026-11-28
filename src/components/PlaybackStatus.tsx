import { useEffect, useState } from 'react'
import { AlertTriangle, Info, Loader2, X } from 'lucide-react'
import { usePlayer } from '../hooks/usePlayer'
import { cancelLoading, dismissNotice } from '../hooks/player/engine'

/**
 * 全局播放状态条：把「正在准备音源 / 起播失败 / 已跳过」三件事摆到所有页面都能看见的位置。
 *
 * 为什么必须做成全局而不是留在播放页：`playerState.notice` / `error` 原先只有
 * NowPlaying 一个渲染出口，于是从搜索 / 日推 / 排行 / 队列 / 收藏页点歌时，
 * 取源失败、自动跳歌、试听片段三种情况在用户侧全部退化成「点了没反应」——
 * 这是本产品最高频的误解来源（见体验审查 U1-2）。
 *
 * 三条约束：
 *  1. 不做成会遮挡内容的浮层：固定贴标题栏下方居中，高度一行，可关闭。
 *  2. 加载态必须给出「还要多久」的量级，而不是只转圈：文案随耗时递进
 *     （准备音源 → 下载缓存 → 网络慢），并给出「取消」。
 *  3. 取消必须真的能中止：调用 engine 的 cancelLoading（内部自增 loadSeq
 *     作废在途取源），否则会出现「点了取消，过一会儿自己响起来」。
 */
const STAGE_SWITCH_MS = 700
const SLOW_MS = 8000
/** 加载态延迟出现：缓存命中的歌 200ms 就出声，立刻弹条再消失比没反馈更烦 */
const REVEAL_DELAY_MS = 250

/** 按已用时间递进的阶段文案：用户要的是「大概还要多久」，不是「正在处理」 */
function stageText(ms: number): string {
  // 不能说「正在下载」：高品质档下取源本身就占 3–9 秒（gdstudio 中继），
  // 渲染层拿不到阶段，硬报阶段会撒谎。这里只说「准备」，把时间量级交代清楚。
  if (ms < STAGE_SWITCH_MS) return '正在准备音源…'
  if (ms < SLOW_MS) return '正在准备音源（首次播放需取源并缓存）…'
  return '网络有点慢，仍在尝试…'
}

/**
 * 起播中的那一行。
 *
 * 单独成组件是为了让「250ms 后才出现」这件事由**挂载/卸载**决定：
 * 每次起播（loadingUrlId 变化）都会以新的 key 重新挂载，内部状态天然重置，
 * 不必在 effect 里同步 setState（那会触发级联渲染，lint 也会拦）。
 */
function LoadingRow({ songName }: { songName?: string }) {
  const [revealed, setRevealed] = useState(false)
  const [elapsed, setElapsed] = useState(0)

  useEffect(() => {
    const startedAt = Date.now()
    const reveal = window.setTimeout(() => setRevealed(true), REVEAL_DELAY_MS)
    const tick = window.setInterval(() => setElapsed(Date.now() - startedAt), 250)
    return () => {
      window.clearTimeout(reveal)
      window.clearInterval(tick)
    }
  }, [])

  if (!revealed) return null

  return (
    <div className="playback-status glass" role="status" aria-live="polite">
      <Loader2 size={14} strokeWidth={2} className="ps-spin" aria-hidden="true" />
      <span className="ps-text">
        {stageText(elapsed)}
        {songName && <em className="ps-song">{songName}</em>}
      </span>
      <button type="button" className="ps-act" onClick={() => cancelLoading()}>
        取消
      </button>
    </div>
  )
}

export default function PlaybackStatus() {
  const { loadingUrlId, currentSong, queue, notice, error, loadAndPlay, next } = usePlayer()

  if (loadingUrlId !== null) {
    // key 用歌曲 id：换歌即换实例，计时与「是否已显示」都从 0 开始
    return <LoadingRow key={String(loadingUrlId)} songName={currentSong?.name} />
  }

  if (!notice && !error) return null

  // error 与 notice 的区别只体现在配色与图标：前者需要用户采取动作，后者是「已替你处理」
  return (
    <div
      className={`playback-status glass${error ? ' is-error' : ''}`}
      role="status"
      aria-live="polite"
    >
      {error ? (
        <AlertTriangle size={14} strokeWidth={2} aria-hidden="true" />
      ) : (
        <Info size={14} strokeWidth={2} aria-hidden="true" />
      )}
      <span className="ps-text">{error || notice}</span>
      {/* 失败态必须给动作出口：原文案只有「关闭」，用户知道原因后仍无处可走。
          重试本曲（manual=true 会清掉错误与「已试无源」记录）；队列里还有别的歌时
          再给「下一首」。两者都走既有引擎入口，不新增播放路径。 */}
      {error && currentSong && (
        <button
          type="button"
          className="ps-act primary"
          title={`重试《${currentSong.name}》`}
          onClick={() => loadAndPlay(currentSong, undefined, true)}
        >
          重试
        </button>
      )}
      {error && queue.length > 1 && (
        <button type="button" className="ps-act" title="播放队列里的下一首" onClick={() => next()}>
          下一首
        </button>
      )}
      <button
        type="button"
        className="ps-act"
        title="关闭提示"
        aria-label="关闭提示"
        onClick={() => dismissNotice()}
      >
        <X size={13} strokeWidth={2} />
      </button>
    </div>
  )
}
