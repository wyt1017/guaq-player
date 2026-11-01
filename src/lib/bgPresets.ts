/**
 * Web 端内置背景视频。
 *
 * 网页端没有主进程，不能弹系统对话框导入本地文件；这里把安装包里同款的两段
 * 循环短片放进 `public/bg-presets/`（vite 会原样输出到 dist 根目录），
 * 网页端直接用相对路径当 `<video src>` 播放。
 *
 * 为什么和桌面端的清单分开写：
 *   桌面端读的是 userData 里的拷贝（走 guaq-media 协议，支持用户自加素材），
 *   网页端读的是打包静态文件（只读、无 IPC）。两边来源不同，但**素材同源**，
 *   用户换端不会觉得是两套东西。
 *
 * 标识复用 Appearance.customBg：桌面端存文件名（`bg-xxx.mp4`），
 * Web 端存 `web:<id>`。靠前缀区分，不需要再加字段。
 */
export interface WebBgVideo {
  id: string
  label: string
  /** 相对 public/ 的路径；拼上 BASE_URL 后即可直接作为 src */
  file: string
}

/** 值前缀：`web:gojo` */
export const WEB_BG_PREFIX = 'web:'

export const WEB_BG_VIDEOS: WebBgVideo[] = [
  { id: 'gojo', label: '五条悟', file: 'bg-presets/preset-gojo.mp4' },
  { id: 'silhouette', label: '剪影', file: 'bg-presets/preset-silhouette.mp4' },
  { id: 'moonlit', label: '月夜', file: 'bg-presets/preset-moonlit.mp4' },
  { id: 'genshin', label: '原神', file: 'bg-presets/preset-genshin.mp4' },
  { id: 'gloom', label: '丧系', file: 'bg-presets/preset-gloom.mp4' },
]

/** 拼出可存进 customBg 的 Web 预设值 */
export function webBgValue(id: string): string {
  return `${WEB_BG_PREFIX}${id}`
}

/** 从 customBg 值解析 Web 内置视频；桌面文件名/空值返回 null */
export function webBgVideo(value: string): WebBgVideo | null {
  if (!value.startsWith(WEB_BG_PREFIX)) return null
  const id = value.slice(WEB_BG_PREFIX.length)
  return WEB_BG_VIDEOS.find((v) => v.id === id) ?? null
}

/**
 * 视频的可播放地址。
 * 用 `./` 相对路径而非 `import.meta.env.BASE_URL`：本项目 vite `base: './'`，
 * 产物里所有资源都是相对引用（见 vite.config.ts 的注释），文档所在目录即根，
 * 因此「开发服务器 / 子路径部署 / Electron file:// 加载 dist」三种场景都成立，
 * 也不需要额外引入 vite 的 client 类型。
 */
export function webBgVideoUrl(v: WebBgVideo): string {
  return `./${v.file}`
}
