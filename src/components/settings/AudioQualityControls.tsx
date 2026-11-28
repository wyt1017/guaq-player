import { AUDIO_QUALITY_META, useAudioQuality } from '../../hooks/useAudioQuality'

/**
 * 在线音质档位。播放页声音浮层与设置页「播放相关」共用。
 *
 * 只改取源请求参数，对**下一首**生效；当前在播文件已经落地，不重新取源打断播放。
 */
export default function AudioQualityControls() {
  const { quality, setAudioQuality } = useAudioQuality()

  return (
    <div className="lyric-field">
      <label>
        在线播放音质 <em className="fx-speed-hint">下一首生效</em>
      </label>
      <div className="lyric-btnrow wrap">
        {AUDIO_QUALITY_META.map((q) => (
          <button
            key={q.id}
            type="button"
            className={`seg${quality === q.id ? ' on' : ''}`}
            aria-pressed={quality === q.id}
            title={q.hint}
            onClick={() => setAudioQuality(q.id)}
          >
            {q.label}
          </button>
        ))}
      </div>
    </div>
  )
}
