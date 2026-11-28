import { useEffect, useRef, useState } from 'react'
import { SlidersHorizontal, X } from 'lucide-react'
import { useFxSettings } from '../hooks/useFxSettings'
import { AUDIO_QUALITY_META, useAudioQuality } from '../hooks/useAudioQuality'
import AudioQualityControls from './settings/AudioQualityControls'
import AudioFxControls from './settings/AudioFxControls'

/**
 * 声音设置浮层：音质档位 + 音效。
 *
 * 「音质」和「音效」是两个独立维度——音质决定取哪份音频文件（128k/320k/FLAC），
 * 音效决定拿到音频之后怎么处理（EQ/混响/空间）。放同一个浮层是因为对用户来说
 * 都是「声音怎么听」，拆两个入口反而难找。
 *
 * 表单已抽到 AudioQualityControls / AudioFxControls，设置页「播放相关」「声音效果」
 * 用的是同一份组件；这里只保留弹层外壳与关闭逻辑。
 */
export default function FxMenu() {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const { quality } = useAudioQuality()
  const { available } = useFxSettings()

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [open])

  const qualityLabel = AUDIO_QUALITY_META.find((q) => q.id === quality)?.label ?? '标准'

  return (
    <div className="fx-btn" ref={rootRef}>
      <button
        type="button"
        className="icon-btn ghost"
        // 入口不做 disabled：不可用时也要能点开，否则面板里那段「为什么不可用」
        // 的说明永远没人看得见（写了解释却被按钮挡在门外）。
        title={
          available
            ? `声音：音质${qualityLabel}`
            : // 原先是「音效不可用（未接入音频图）」——「音频图」是内部实现名词，
              // 用户读到「不可用」只会以为功能坏了或要付费（体验审查 U2-1）。
              `声音设置：音质${qualityLabel} · 音效等歌曲播放后可调`
        }
        aria-label="声音设置"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <SlidersHorizontal size={17} strokeWidth={2} />
      </button>

      {open && (
        <div
          className="fx-menu glass-soft"
          role="dialog"
          aria-label="声音设置"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="lyric-menu-head">
            <span>声音</span>
            <button
              type="button"
              className="icon-btn ghost"
              aria-label="关闭"
              onClick={() => setOpen(false)}
            >
              <X size={14} />
            </button>
          </div>

          <AudioQualityControls />
          <AudioFxControls />
        </div>
      )}
    </div>
  )
}
