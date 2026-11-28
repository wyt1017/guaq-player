/**
 * Web 端内置背景素材（图片 + 视频）。
 *
 * 网页端没有主进程，不能弹系统对话框导入本地文件；这里把安装包里同款的
 * 循环短片/壁纸放进 `public/bg-presets/`（vite 会原样输出到 dist 根目录），
 * 网页端直接用相对路径当 `<video src>` / `<img src>`。
 *
 * 为什么和桌面端的清单分开写：
 *   桌面端读的是 userData 里的拷贝（走 guaq-media 协议，支持用户自加素材），
 *   网页端读的是打包静态文件（只读、无 IPC）。两边来源不同，但**素材同源**，
 *   用户换端不会觉得是两套东西。清单顺序/展示名应与
 *   `electron/background.ts` 的 PRESETS 保持一致。
 *
 * 标识复用 Appearance.customBg：桌面端存文件名（`bg-xxx.mp4`），
 * Web 端存 `web:<id>`。靠前缀区分，不需要再加字段。
 */
export interface WebBgPreset {
  id: string
  label: string
  /** 相对 public/ 的路径；拼上 BASE_URL 后即可直接作为 src */
  file: string
  /** 渲染分支用：图片铺底 vs 循环视频铺底 */
  type: 'image' | 'video'
}

/** 值前缀：`web:gojo` */
export const WEB_BG_PREFIX = 'web:'

export const WEB_BG_PRESETS: WebBgPreset[] = [
  { id: 'gojo', label: '五条悟', file: 'bg-presets/preset-gojo.mp4', type: 'video' },
  { id: 'silhouette', label: '剪影', file: 'bg-presets/preset-silhouette.mp4', type: 'video' },
  { id: 'moonlit', label: '月夜', file: 'bg-presets/preset-moonlit.mp4', type: 'video' },
  { id: 'genshin', label: '原神', file: 'bg-presets/preset-genshin.mp4', type: 'video' },
  { id: 'gloom', label: '丧系', file: 'bg-presets/preset-gloom.mp4', type: 'video' },
  { id: 'headphone', label: '潮流耳机', file: 'bg-presets/preset-headphone.jpg', type: 'image' },
  { id: 'halo', label: '天使光环', file: 'bg-presets/preset-halo.mp4', type: 'video' },
  { id: 'city', label: '城市夜景', file: 'bg-presets/preset-city.mp4', type: 'video' },
  { id: 'portrait', label: '名画肖像', file: 'bg-presets/preset-portrait.jpg', type: 'image' },
  { id: 'storm', label: '星海乌云', file: 'bg-presets/preset-storm.jpg', type: 'image' },
]

/** 拼出可存进 customBg 的 Web 预设值 */
export function webBgValue(id: string): string {
  return `${WEB_BG_PREFIX}${id}`
}

/** 从 customBg 值解析 Web 内置素材；桌面文件名/空值返回 null */
export function webBgPreset(value: string): WebBgPreset | null {
  if (!value.startsWith(WEB_BG_PREFIX)) return null
  const id = value.slice(WEB_BG_PREFIX.length)
  return WEB_BG_PRESETS.find((v) => v.id === id) ?? null
}

/**
 * 素材的可播放/可显示地址。
 * 用 `./` 相对路径而非 `import.meta.env.BASE_URL`：本项目 vite `base: './'`，
 * 产物里所有资源都是相对引用（见 vite.config.ts 的注释），文档所在目录即根，
 * 因此「开发服务器 / 子路径部署 / Electron file:// 加载 dist」三种场景都成立，
 * 也不需要额外引入 vite 的 client 类型。
 */
export function webBgPresetUrl(v: WebBgPreset): string {
  return `./${v.file}`
}
