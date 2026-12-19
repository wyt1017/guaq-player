import { useEffect, useRef, useState } from 'react'
import { SlidersHorizontal, X } from 'lucide-react'
import { useFxSettings } from '../hooks/useFxSettings'
import { AUDIO_QUALITY_META, useAudioQuality } from '../hooks/useAudioQuality'
import AudioQualityControls from './settings/AudioQualityControls'
import AudioFxControls from './settings/AudioFxControls'
import IconButton from './ui/IconButton'

interface FxMenuProps {
  /** icon = 圆形图标按钮（底部播放条）；button = 胶囊文字按钮（页头） */
  variant?: 'icon' | 'button'
}

/**
 * 声音设置浮层：音质档位 + 音效。
 *
 * 「音质」和「音效」是两个独立维度——音质决定取哪份音频文件（128k/320k/FLAC），
 * 音效决定拿到音频之后怎么处理（EQ/混响/空间）。放同一个浮层是因为对用户来说
 * 都是「声音怎么听」，拆两个入口反而难找。
 */
export default function FxMenu({ variant = 'icon' }: FxMenuProps) {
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
  const title = available
    ? `声音：音质${qualityLabel}`
    : `声音设置：音质${qualityLabel} · 音效等歌曲播放后可调`

  return (
    <div className="fx-btn" ref={rootRef}>
      {variant === 'button' ? (
        <button
          type="button"
          className="ui-btn ui-btn-secondary ui-btn-sm"
          title={title}
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <SlidersHorizontal size={15} strokeWidth={2} />
          <span>音效</span>
        </button>
      ) : (
        <IconButton
          label="声音设置"
          title={title}
          aria-expanded={open}
          // 入口不做 disabled：不可用时也要能点开，面板里会解释原因
          onClick={() => setOpen((v) => !v)}
        >
          <SlidersHorizontal size={18} strokeWidth={2} />
        </IconButton>
      )}

      {open && (
        <div
          className="fx-menu glass-soft"
          role="dialog"
          aria-label="声音设置"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="lyric-menu-head">
            <span>声音</span>
            <IconButton label="关闭" size="sm" onClick={() => setOpen(false)}>
              <X size={14} />
            </IconButton>
          </div>

          <AudioQualityControls />
          <AudioFxControls />
        </div>
      )}
    </div>
  )
}
