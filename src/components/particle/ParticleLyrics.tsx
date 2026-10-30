import { forwardRef, useMemo } from 'react'
import type { LyricLine } from '../../hooks/player/types'
import { activeLyricIndex } from '../../lib/lyrics'

interface Props {
  lines: LyricLine[]
  /** 当前播放位置（秒），由调用方订阅 250ms 进度通道传入 */
  position: number
  /** 用户设置的歌词偏移（秒） */
  offset: number
  onSeek: (t: number) => void
  /** 取源中 / 无歌词时的占位文案 */
  placeholder?: string
}

/**
 * 粒子空间的歌词层：DOM 玻璃叠加，**不做 3D 文字网格**。
 *
 * 但它会「借」点云的姿态 —— 容器读 `--ps-yaw` / `--ps-pitch`（由 ParticleStage
 * 每帧写入，与 WebGL 的 uModel 同帧同源），配合 CSS 里与相机对齐的 `--ps-persp`，
 * 两块才会被看成同一块空间（见 docs/粒子空间方案.md §6.12）。
 *
 * 为什么用 DOM 而不是把文字烘成贴图：文字更清晰、可选中、可点击 seek，
 * 且不引入字体图集与额外 draw call。
 */
const ParticleLyrics = forwardRef<HTMLDivElement, Props>(function ParticleLyrics(
  { lines, position, offset, onSeek, placeholder },
  ref,
) {
  const times = useMemo(() => lines.map((l) => l.time), [lines])
  // 偏移可能是脏数据（NaN），activeLyricIndex 内部会挡住非有限值
  const active = useMemo(
    () => activeLyricIndex(times, position + offset),
    [times, position, offset],
  )

  // 最多三行：上一句 / 当前 / 下一句。再多会盖住点云。
  //
  // ⚠️ 必须按**文本**去重，不能只按索引：副歌重复时相邻两行文本完全一样
  // （「当时去到哪里都会被人排斥」连续出现两次很常见），只按索引判断会同时渲染出
  // 两行一模一样的字，看起来像「有两份歌词」。
  const cur = active >= 0 ? lines[active] : null
  const curText = cur?.text.trim()
  const prevRaw = active > 0 ? lines[active - 1] : null
  const prev = prevRaw && prevRaw.text.trim() !== curText ? prevRaw : null
  const nextRaw = active >= 0 && active + 1 < lines.length ? lines[active + 1] : (lines[0] ?? null)
  const next =
    nextRaw && nextRaw.text.trim() !== curText && nextRaw.text.trim() !== prev?.text.trim()
      ? nextRaw
      : null

  return (
    <div className="ps-lyrics-anchor">
      {/* 内层才做 3D transform：外层只负责 translateX(-50%) 水平居中。
          混在一层里，translateX 会改掉 transform-origin 的实际位置，轴心就和封面中心对不上了。 */}
      <div className="ps-lyrics" ref={ref}>
        {lines.length === 0 ? (
          <p className="ps-line ps-line-empty">{placeholder ?? '暂无歌词'}</p>
        ) : (
          <>
            {prev && (
              <p className="ps-line adjacent" onClick={() => onSeek(prev.time)}>
                {prev.text}
              </p>
            )}
            {cur && (
              <p className="ps-line active" onClick={() => onSeek(cur.time)}>
                {cur.text}
              </p>
            )}
            {next && next !== cur && (
              <p className="ps-line adjacent" onClick={() => onSeek(next.time)}>
                {next.text}
              </p>
            )}
          </>
        )}
      </div>
      {/* 视觉歌词之外给读屏用的当前句。整块歌词每 250ms 变一次，直接朗读会刷屏，
          所以只放一句 aria-live=polite 的副本 */}
      <span className="sr-only" aria-live="polite">
        {cur?.text ?? ''}
      </span>
    </div>
  )
})

export default ParticleLyrics
