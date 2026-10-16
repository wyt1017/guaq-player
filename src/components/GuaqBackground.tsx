import { useState } from 'react'
import { usePlayer } from '../hooks/usePlayer'
import { coverUrl } from '../lib/mediaUrl'
import SpectrumWave from './SpectrumWave'

interface Props {
  /** 背景模式：blob=三团漂移光影；cover=封面模糊铺底；wave=频谱波形 */
  mode: 'blob' | 'cover' | 'wave'
}

/**
 * 整页氛围层。三种模式由 <html data-bg-mode> 之外的 prop 直接切换结构：
 *  · blob  —— 三团随歌漂移的径向渐变，--guaq-pulse 驱动呼吸（原有能力）
 *  · cover —— 当前封面高斯模糊放大铺底，配暗化遮罩保证前景文字对比度
 *  · wave  —— canvas 频谱波形（见 SpectrumWave）
 *
 * 为什么 blob/wave 用 prop 切换而主题用 data 属性：这三者的 **DOM 结构不同**
 * （div 团 / canvas），CSS 无法凭空生成元素；而歌词主题只是同一结构的样式差异，
 * 故走 data 属性。区分标准是「结构是否变化」，不是「是否算主题」。
 */
export default function GuaqBackground({ mode }: Props) {
  const { currentSong } = usePlayer()
  const cover = coverUrl(currentSong?.cover)

  // 封面加载失败时退回主色柔光占位。
  //
  // 为什么必须有：`cover` 是**地址字符串**，只要地址非空就会渲染 <img>，
  // 而图片是否真的能取到是另一回事（曾实测某专辑原图 8.23MB 超过封面代理
  // 上限被 413 拒掉）。此时 <img> 静默失败、alt="" 又什么都不显示，
  // 结果只剩遮罩那层平色 —— 观感上「背景一片死黑」，与「没有封面」无从区分，
  // 用户也无从判断是图挂了还是设计如此。
  //
  // 记「失败的地址」而不是布尔值：换歌即换 cover，地址一变就自动不再算失败，
  // 不需要额外的 effect 去重置状态（用布尔值会一直卡在 true，之后每首歌都只剩占位）。
  const [failedCover, setFailedCover] = useState('')
  const coverOk = cover !== '' && cover !== failedCover

  return (
    <div className="guaq-bg" aria-hidden="true">
      {mode === 'blob' && (
        <>
          <div className="blob blob-a" />
          <div className="blob blob-b" />
          <div className="blob blob-c" />
        </>
      )}

      {mode === 'cover' && (
        <>
          {/* 封面铺底：放大 + 模糊，避免边缘露出底色；key 让换歌时重新淡入 */}
          {coverOk ? (
            <img
              key={cover}
              className="bg-cover"
              src={cover}
              alt=""
              onError={() => setFailedCover(cover)}
            />
          ) : (
            <div className="bg-cover-empty" />
          )}
          {/* 暗化遮罩：封面亮度不可控，必须压暗才能保证歌词/控件的对比度 */}
          <div className="bg-cover-scrim" />
        </>
      )}

      {mode === 'wave' && <SpectrumWave />}
    </div>
  )
}
