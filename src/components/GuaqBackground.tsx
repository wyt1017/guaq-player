import { useEffect, useLayoutEffect, useState } from 'react'
import { usePlayer } from '../hooks/usePlayer'
import { coverUrl } from '../lib/mediaUrl'
import { webBgPreset, webBgPresetUrl } from '../lib/bgPresets'
import { sampleBgLuma, scrimFromLuma } from '../lib/bgLuma'
import SpectrumWave from './SpectrumWave'

interface Props {
  /** 背景模式：blob=三团漂移光影；cover=封面模糊铺底；wave=频谱波形；custom=自选图片 */
  mode: 'blob' | 'cover' | 'wave' | 'custom'
  /** custom 模式的背景图文件名（userData/backgrounds 内）。空 = 未设置 */
  customBg: string
}

/**
 * 封面线性亮度达到这个值就算「偏亮」，需要开可读性保护（见 index.css 的
 * `html[data-bg-protect='1']`）。取 0.2 ≈ 中灰 #808080：再低就是常见的深色封面，
 * 开了只会平白多一层阴影与更深的玻璃面板。
 */
const BRIGHT_COVER_LUMA = 0.2

/**
 * 整页氛围层。四种模式由 <html data-bg-mode> 之外的 prop 直接切换结构：
 *  · blob   —— 三团随歌漂移的径向渐变，--guaq-pulse 驱动呼吸（原有能力）
 *  · cover  —— 当前封面高斯模糊放大铺底，配暗化遮罩保证前景文字对比度
 *  · wave   —— canvas 频谱波形（见 SpectrumWave）
 *  · custom —— 用户自选图片铺底（guaq-media://bg 协议读取），配暗化遮罩
 *
 * 为什么 blob/wave/custom 用 prop 切换而主题用 data 属性：这几者的 **DOM 结构
 * 不同**（div 团 / canvas / img），CSS 无法凭空生成元素；而歌词主题只是同一
 * 结构的样式差异，故走 data 属性。区分标准是「结构是否变化」，不是「是否算主题」。
 *
 * 粒子空间隔离：自定义背景只活在本组件内；ParticleSpace 是独立视图
 * （App.tsx 里 view === 'particle' 才挂载的 canvas），不接收任何背景状态，
 * 天然看不到自定义图 —— 这是设计约束，改动时不得把 customBg 传出本组件。
 * ⚠ 但本组件是 position:fixed 铺满**整窗**的，而粒子空间的黑底只在 .app-main 里，
 * 页眉（.titlebar）自身没有背景 —— 因此进入粒子空间时必须由 CSS
 * （particle.css 的 `.app[data-view='particle'] .guaq-bg`）把这一层收起，
 * 否则自定义/封面背景会从页眉透出来，与下方黑底舞台形成断层。
 */
export default function GuaqBackground({ mode, customBg }: Props) {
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

  // 封面亮度是否偏亮（决定 cover 模式开不开可读性保护）。
  // 采样结果与封面地址绑定：地址对不上（刚换封面 / 采样还没回来）时按「偏亮」处理 ——
  // 宁可多一层保护，也不要让亮封面先糊几帧。
  const [sampledCover, setSampledCover] = useState<{ src: string; bright: boolean } | null>(null)
  const coverBright = sampledCover?.src === cover ? sampledCover.bright : true

  // 自定义背景同理：文件可能被清理/损坏（404），记失败地址并回落 blob。
  const [failedBg, setFailedBg] = useState('')
  // Web 端内置素材（web:<id>）：打包在 public/ 的静态文件，不走 guaq-media 协议。
  // 图片/视频都从这里取 src，类型决定渲染 <img> 还是 <video>。
  const webPreset = webBgPreset(customBg)
  const webSrc = webPreset ? webBgPresetUrl(webPreset) : ''
  // 桌面端才有本地素材地址（Web 端 window.guaq 不存在 → 空串）
  const bgSrc = webSrc || (window.guaq && customBg ? window.guaq.bgUrl(customBg) : '')
  const bgOk = bgSrc !== '' && bgSrc !== failedBg
  // 视频分支：Web 内置素材看 type，桌面端看扩展名
  const bgIsVideo = webPreset ? webPreset.type === 'video' : /\.(mp4|webm)$/i.test(customBg)

  // 亮度采样 → 压暗遮罩下限（写 CSS 变量 --bg-scrim-min，消费方见 index.css）。
  //
  // 为什么放在这里而不是 useAppearance：采样对象是「最终解析出来的素材地址」，
  // 只有本组件知道 web:<id> 与桌面文件名的区别；而且背景切换不触发外观偏好变更，
  // 放在偏好层会漏掉「点图库换图但 bgMode 没变」的路径。
  //
  // 失败不写变量：CSS 用默认 0.9 兜底，宁可压得保守也不让文字糊掉。
  // 也不在切换时清空旧值 —— 旧值只会让新素材短暂偏暗，比「先亮后暗」
  // （文字闪一段时间不可读）安全。
  useEffect(() => {
    if (mode !== 'custom' || !bgOk) return
    let alive = true
    void sampleBgLuma(bgSrc, bgIsVideo).then((luma) => {
      if (!alive || luma < 0) return
      document.documentElement.style.setProperty('--bg-scrim-min', scrimFromLuma(luma).toFixed(3))
    })
    return () => {
      alive = false
    }
  }, [mode, bgOk, bgSrc, bgIsVideo])

  // 封面亮度采样：只决定「开不开可读性保护」，不参与遮罩（封面遮罩是固定档）。
  // 换封面时先回到「偏亮」，采样回来再定 —— 方向偏安全。
  useEffect(() => {
    if (mode !== 'cover' || !coverOk) return
    let alive = true
    void sampleBgLuma(cover, false).then((luma) => {
      if (!alive || luma < 0) return
      setSampledCover({ src: cover, bright: luma >= BRIGHT_COVER_LUMA })
    })
    return () => {
      alive = false
    }
  }, [mode, coverOk, cover])

  // 可读性保护开关（index.css 的 html[data-bg-protect='1']）：
  //   custom 一律开；cover 只在封面偏亮时开；blob / wave 不开。
  // 用 layout effect：赶在浏览器绘制之前写属性，避免首帧没有保护。
  useLayoutEffect(() => {
    const protect = mode === 'custom' || (mode === 'cover' && coverBright)
    document.documentElement.dataset.bgProtect = protect ? '1' : '0'
  }, [mode, coverBright])

  return (
    <div className="guaq-bg" aria-hidden="true">
      {(mode === 'blob' || (mode === 'custom' && !bgOk)) && (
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

      {mode === 'custom' && bgOk && (
        <>
          {/* 自选素材铺底：轻微模糊放大（防羽化边缘）+ 与封面同款暗化遮罩。
              遮罩复用 .bg-cover-scrim：其对比度已按纯白封面实测达标，
              用户自选素材亮度同样不可控，直接复用已验证的组合最稳。
              视频（含 Web 端内置视频）：静音 + 循环 + playsinline
              ——自动播放策略要求静音；循环短片正好当动态壁纸。 */}
          {bgIsVideo ? (
            <video
              key={bgSrc}
              className="bg-custom"
              src={bgSrc}
              autoPlay
              loop
              muted
              playsInline
              onError={() => setFailedBg(bgSrc)}
            />
          ) : (
            <img
              key={bgSrc}
              className="bg-custom"
              src={bgSrc}
              alt=""
              onError={() => setFailedBg(bgSrc)}
            />
          )}
          {/* 遮罩不透明度由「背景玻璃」滑杆的 --bg-glass 控制（bg-custom-scrim） */}
          <div className="bg-cover-scrim bg-custom-scrim" />
        </>
      )}

      {mode === 'wave' && <SpectrumWave />}
    </div>
  )
}
