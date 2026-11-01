import { useEffect, useRef, useState } from 'react'
import { Palette, Plus, X } from 'lucide-react'
import {
  BG_MODE_META,
  LYRIC_THEME_META,
  type BgMode,
  type LyricTheme,
} from '../hooks/useAppearance'
import { WEB_BG_VIDEOS, webBgValue, webBgVideoUrl } from '../lib/bgPresets'

interface Props {
  lyricTheme: LyricTheme
  bgMode: BgMode
  /** custom 模式当前选中的背景素材文件名（空 = 未设置） */
  customBg: string
  /** 背景玻璃程度乘数（0~2，1=默认；只作用于背景素材层+遮罩） */
  bgGlass: number
  onLyricTheme: (v: LyricTheme) => void
  onBgMode: (v: BgMode) => void
  /** 设置/清空自定义背景素材文件名 */
  onCustomBg: (file: string) => void
  /** 调背景玻璃程度（拖滑杆实时生效） */
  onBgGlass: (v: number) => void
}

/** 图库列表项（preload 桥返回）：preset 项来自安装包，不可删除 */
interface BgItem {
  file: string
  name: string
  type: 'image' | 'video'
  preset: boolean
}

/**
 * 外观设置：歌词主题 + 背景模式。
 *
 * 交互与 LyricPrefsMenu 保持一致（左键开合、Esc 关闭、点击外部关闭），
 * 但**不复用**那个组件：那个是桌面歌词浮窗的样式设置（字号/配色/锁定，
 * 需经 IPC 下发），这里是主窗口内的观感，两者受众与副作用完全不同。
 *
 * 关闭走 window 级 mousedown + Esc，**不用 fixed 遮罩**：本组件在 .np-controls
 * （.glass，带 backdrop-filter）内，该祖先会成为 fixed 后代的包含块，遮罩被压缩
 * 到控制条内部，点窗口其它地方关不掉。详见 LyricPrefsMenu 的注释。
 */
export default function AppearanceMenu({
  lyricTheme,
  bgMode,
  customBg,
  bgGlass,
  onLyricTheme,
  onBgMode,
  onCustomBg,
  onBgGlass,
}: Props) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  /** 图库列表（内置预设 + 用户自加） */
  const [bgItems, setBgItems] = useState<BgItem[]>([])
  /** 导入/删除等操作的提示（取消/过大/失败），显示在图库下方 */
  const [bgError, setBgError] = useState('')
  /** 导入进行中：防重复点开文件对话框 */
  const [importing, setImporting] = useState(false)

  const isDesktop = typeof window !== 'undefined' && !!window.guaq

  /** 拉取图库列表（打开菜单或进入自定义档时刷新一次） */
  const refreshBgList = () => {
    if (!isDesktop) return
    window
      .guaq!.listBackgrounds()
      .then(setBgItems)
      .catch(() => setBgItems([]))
  }

  useEffect(() => {
    if (open && bgMode === 'custom') refreshBgList()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, bgMode])

  // Web 端的旧偏好兜底：bgMode 已是 custom 但没选过素材（早于本功能升级），
  // 自动补上第一个内置预设，否则「自定义」档看起来毫无效果。
  useEffect(() => {
    if (!isDesktop && bgMode === 'custom' && !customBg) {
      onCustomBg(webBgValue(WEB_BG_VIDEOS[0].id))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isDesktop, bgMode, customBg])

  /** 弹系统对话框选图/视频。主进程拷贝落盘成功后回传文件名并刷新列表 */
  const pickBackground = async () => {
    if (!window.guaq || importing) return
    setBgError('')
    setImporting(true)
    try {
      const r = await window.guaq.importBackground(customBg || undefined)
      if (r.ok && r.file) {
        onCustomBg(r.file)
        refreshBgList()
      } else if (r.error && r.error !== '已取消') {
        setBgError(r.error)
      }
    } catch {
      setBgError('导入失败，请重试')
    } finally {
      setImporting(false)
    }
  }

  /** 选用某个背景素材 */
  const chooseBg = (file: string) => {
    setBgError('')
    onCustomBg(file)
  }

  /** 删除用户自加的素材。删的是当前选中的 → 清空选择（背景回落光影） */
  const deleteBg = async (file: string) => {
    if (!window.guaq) return
    if (customBg === file) onCustomBg('')
    setBgError('')
    try {
      await window.guaq.removeBackground(file)
    } catch {
      /* 删除失败不打断：列表刷新后仍在，可再删 */
    }
    refreshBgList()
  }

  /** 恢复默认：删文件 + 清偏好 + 退回光影模式 */
  const clearBackground = () => {
    if (window.guaq && customBg) void window.guaq.removeBackground(customBg)
    onCustomBg('')
    setBgError('')
    onBgMode('blob')
  }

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

  return (
    <div className="appearance-btn" ref={rootRef}>
      <button
        type="button"
        className="icon-btn ghost"
        title="外观设置"
        aria-label="外观设置"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <Palette size={17} strokeWidth={2} />
      </button>

      {open && (
        <div
          className="lyric-menu glass-soft"
          role="dialog"
          aria-label="外观设置"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="lyric-menu-head">
            <span>外观设置</span>
            <button
              type="button"
              className="icon-btn ghost"
              aria-label="关闭"
              onClick={() => setOpen(false)}
            >
              <X size={14} />
            </button>
          </div>

          {/* 歌词主题 */}
          <div className="lyric-field">
            <label>歌词主题</label>
            <div className="lyric-btnrow wrap">
              {LYRIC_THEME_META.map((t) => (
                <button
                  key={t.key}
                  type="button"
                  className={`seg${lyricTheme === t.key ? ' on' : ''}`}
                  aria-pressed={lyricTheme === t.key}
                  title={t.hint}
                  onClick={() => onLyricTheme(t.key)}
                >
                  {t.label}
                </button>
              ))}
            </div>
          </div>

          {/* 背景模式 */}
          <div className="lyric-field">
            <label>背景模式</label>
            <div className="lyric-btnrow wrap">
              {BG_MODE_META.map((b) => (
                <button
                  key={b.key}
                  type="button"
                  className={`seg${bgMode === b.key ? ' on' : ''}`}
                  aria-pressed={bgMode === b.key}
                  title={b.hint}
                  onClick={() => onBgMode(b.key)}
                >
                  {b.label}
                </button>
              ))}
            </div>
          </div>

          {/* 自定义背景图库：桌面端=本地素材（内置预设 + 用户导入），
              Web 端=内置渐变预设（网页端没有主进程，不提供导入）。
              custom 模式才展开，避免菜单被撑得过长。 */}
          {bgMode === 'custom' && (
            <div className="lyric-field">
              <label>背景素材</label>
              {isDesktop ? (
                <div className="bg-gallery">
                  {bgItems.map((it) => {
                    const url = window.guaq!.bgUrl(it.file)
                    const selected = customBg === it.file
                    return (
                      <div key={it.file} className={`bg-gitem${selected ? ' on' : ''}`}>
                        <button
                          type="button"
                          className="bg-gthumb"
                          title={it.name}
                          aria-pressed={selected}
                          onClick={() => chooseBg(it.file)}
                        >
                          {it.type === 'video' ? (
                            <video src={url} muted playsInline preload="metadata" />
                          ) : (
                            <img src={url} alt="" />
                          )}
                          {it.type === 'video' && <span className="bg-gbadge">视频</span>}
                        </button>
                        <span className="bg-gname" title={it.name}>
                          {it.name}
                        </span>
                        {!it.preset && (
                          <button
                            type="button"
                            className="bg-gdel"
                            aria-label={`删除 ${it.name}`}
                            onClick={() => void deleteBg(it.file)}
                          >
                            <X size={11} />
                          </button>
                        )}
                      </div>
                    )
                  })}
                  <div className="bg-gitem bg-gadd">
                    <button
                      type="button"
                      className="bg-gthumb"
                      title="添加本地图片或视频"
                      disabled={importing}
                      onClick={pickBackground}
                    >
                      <Plus size={18} />
                      <span className="bg-gname">{importing ? '导入中…' : '添加'}</span>
                    </button>
                  </div>
                </div>
              ) : (
                /* Web 端：内置视频（打包在 public/bg-presets），缩略图用
                   <video preload="metadata"> 取首帧，不另做截图生成 */
                <div className="bg-gallery">
                  {WEB_BG_VIDEOS.map((v) => {
                    const value = webBgValue(v.id)
                    const selected = customBg === value
                    return (
                      <div key={v.id} className={`bg-gitem${selected ? ' on' : ''}`}>
                        <button
                          type="button"
                          className="bg-gthumb"
                          title={v.label}
                          aria-pressed={selected}
                          onClick={() => chooseBg(value)}
                        >
                          <video src={webBgVideoUrl(v)} muted playsInline preload="metadata" />
                          <span className="bg-gbadge">视频</span>
                        </button>
                        <span className="bg-gname" title={v.label}>
                          {v.label}
                        </span>
                      </div>
                    )
                  })}
                </div>
              )}
              <div className="lyric-btnrow wrap" style={{ marginTop: 6 }}>
                {customBg && (
                  <button type="button" className="seg" onClick={clearBackground}>
                    恢复默认
                  </button>
                )}
              </div>

              {/* 背景玻璃滑杆：只作用于背景素材层（模糊+透明度）与压暗遮罩，
                  写入 --bg-glass 乘数，UI 玻璃面板不受影响。
                  拖动即时生效并持久化。桌面/网页端通用。 */}
              <div className="lyric-field">
                <label>
                  背景玻璃 · {Math.round(bgGlass * 100)}%
                </label>
                <input
                  type="range"
                  className="bg-alpha-range"
                  min={0}
                  max={200}
                  step={5}
                  value={Math.round(bgGlass * 100)}
                  aria-label="背景玻璃程度"
                  onChange={(e) => onBgGlass(Number(e.target.value) / 100)}
                />
                <p className="lyric-menu-tip" style={{ marginTop: 4 }}>
                  左=清晰锐利，右=磨砂柔化（100% 为默认）。压暗会按素材亮度自动调节：
                  暗色素材几乎不压，亮色素材才加严以保证文字可读
                </p>
              </div>
              {bgError && (
                <p className="lyric-menu-tip" role="alert" style={{ opacity: 0.75 }}>
                  {bgError}
                </p>
              )}
            </div>
          )}

          <p className="lyric-menu-tip">
            {LYRIC_THEME_META.find((t) => t.key === lyricTheme)?.hint} ·{' '}
            {BG_MODE_META.find((b) => b.key === bgMode)?.hint}
          </p>
        </div>
      )}
    </div>
  )
}
