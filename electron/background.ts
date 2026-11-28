// 自定义背景图/视频：图库列表（内置预设 + 用户添加）+ 导入 + 删除。
//
// 为什么拷贝而不引用原路径：原文件被移动/删除后背景就失效了；拷进 userData
// 让背景的生命周期与用户磁盘上的原始文件解耦，卸载清目录也干净。
// 内置预设同理：随安装包放在 dist-electron/assets/bg-presets（dev 与打包
// 同为 __dirname 相对路径，与窗口图标同约定），选择时拷一份到 userData，
// 之后的读取/选择与用户自加的完全同构 —— 下游协议、校验只认 userData 一处。
//
// 安全边界：
//   · 扩展名白名单（图片 jpg/jpeg/png/webp，视频 mp4/webm）；
//   · 体积上限：图片 20MB，视频 200MB（本地磁盘，放得下 4K 短循环即可）；
//   · 渲染层永远只拿到**文件名**，拿不到绝对路径 —— 读取走
//     guaq-media://bg 协议（见 mediaProtocol.ts），那里再做一次同样的
//     文件名校验，两条入口的规则只维护一份（本文件的导出）。
import { BrowserWindow, app, dialog, ipcMain } from 'electron'
import { copyFile, mkdir, readdir, rm, stat } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { extname, join } from 'node:path'
import { dlog } from './log'

/** 背景素材存放目录：userData/backgrounds。惰性求值（每次现取），
    与 audioCache 的 getAudioCacheDir 同理：dev 期 setPath 后常量会失真。 */
export function getBackgroundsDir(): string {
  return join(app.getPath('userData'), 'backgrounds')
}

/** 内置预设目录：随包分发（esbuild 产出的 main.js 的 __dirname 即 dist-electron） */
function getPresetsDir(): string {
  return join(__dirname, 'assets', 'bg-presets')
}

/** 内置预设清单：file 是安装包内的 ASCII 文件名，name 是界面展示名。
    文件名必须 ASCII（跨平台/打包安全），中文名只作展示。
    图片与视频混排由 bgTypeInfo 判定（扩展名白名单），这里不区分。 */
const PRESETS: { file: string; name: string }[] = [
  { file: 'preset-gojo.mp4', name: '五条悟' },
  { file: 'preset-silhouette.mp4', name: '剪影' },
  { file: 'preset-moonlit.mp4', name: '月夜' },
  { file: 'preset-genshin.mp4', name: '原神' },
  { file: 'preset-gloom.mp4', name: '丧系' },
  { file: 'preset-headphone.jpg', name: '潮流耳机' },
  { file: 'preset-halo.mp4', name: '天使光环' },
  { file: 'preset-city.mp4', name: '城市夜景' },
  { file: 'preset-portrait.jpg', name: '名画肖像' },
  { file: 'preset-storm.jpg', name: '星海乌云' },
]

/** 扩展名 → { MIME, 类型 }。既是导入白名单，也是 guaq-media://bg 的 content-type 表 */
const BG_TYPES: Record<string, { mime: string; type: 'image' | 'video' }> = {
  '.jpg': { mime: 'image/jpeg', type: 'image' },
  '.jpeg': { mime: 'image/jpeg', type: 'image' },
  '.png': { mime: 'image/png', type: 'image' },
  '.webp': { mime: 'image/webp', type: 'image' },
  '.mp4': { mime: 'video/mp4', type: 'video' },
  '.webm': { mime: 'video/webm', type: 'video' },
}

/** 体积上限：图片 20MB；视频 200MB（4K 短循环的合理余量） */
export const MAX_BG_BYTES = { image: 20 * 1024 * 1024, video: 200 * 1024 * 1024 }

/** 按文件名取类型信息；不认识的扩展名返回 null */
export function bgTypeInfo(file: string): { mime: string; type: 'image' | 'video' } | null {
  const dot = file.lastIndexOf('.')
  if (dot === -1) return null
  return BG_TYPES[extname(file).toLowerCase()] ?? null
}

/** 兼容旧调用的 MIME 查询 */
export function bgMimeOf(file: string): string | null {
  return bgTypeInfo(file)?.mime ?? null
}

/** 用户自加文件的命名前缀（导入时生成）。预设拷贝不走这个前缀 */
const USER_FILE_RE = /^bg-[a-z0-9-]+\.[a-z0-9]+$/i

/**
 * 渲染层传来的文件名是否安全。
 * 必须是纯文件名：不含任何路径分隔符、不是「..」之类的穿越尝试，
 * 且扩展名在白名单内。guaq-media://bg 与 bg:import 的删除旧图两条
 * 入口都走这里，规则只写一遍。
 */
export function bgFilenameAllowed(file: string): boolean {
  if (!file) return false
  if (file.includes('/') || file.includes('\\') || file.includes('..')) return false
  return bgTypeInfo(file) !== null
}

/** 图库列表项。preset=true 的项由安装包提供，删除按钮不展示 */
export interface BgListItem {
  file: string
  name: string
  type: 'image' | 'video'
  preset: boolean
}

/** 列出图库：内置预设（缺拷贝则补上）+ 用户自加文件 */
async function listBackgrounds(): Promise<BgListItem[]> {
  const dir = getBackgroundsDir()
  await mkdir(dir, { recursive: true })

  // 预设：安装包里有 → userData 缺则补拷。拷贝失败不炸列表（下次再补）。
  const out: BgListItem[] = []
  for (const p of PRESETS) {
    const info = bgTypeInfo(p.file)
    if (!info) continue
    const dst = join(dir, p.file)
    try {
      await stat(dst)
    } catch {
      await copyFile(join(getPresetsDir(), p.file), dst).catch((err) => {
        dlog('[bg] 预设拷贝失败 %s: %o', p.file, err)
      })
    }
    out.push({ file: p.file, name: p.name, type: info.type, preset: true })
  }

  // 用户自加：只认导入时生成的命名前缀（天然排除预设拷贝，不会重复出现）
  const userItems: BgListItem[] = []
  try {
    const names = await readdir(dir)
    for (const file of names) {
      if (!USER_FILE_RE.test(file) || !bgFilenameAllowed(file)) continue
      const info = bgTypeInfo(file)
      if (!info) continue
      userItems.push({ file, name: file.replace(/\.[^.]+$/, ''), type: info.type, preset: false })
    }
  } catch {
    // 目录读不到（理论上 mkdir 已建好）只返回预设，不炸面板
  }
  // 新加的排前面（按文件名里的时间戳倒序）
  userItems.reverse()
  return [...out, ...userItems]
}

export interface BackgroundImportPayload {
  ok: boolean
  /** 拷入 userData 后的纯文件名，ok 为 true 时有效 */
  file?: string
  error?: string
}

export function registerBackgroundIpc(): void {
  // 图库列表：渲染层打开自定义面板时拉取
  ipcMain.handle('bg:list', (): Promise<BgListItem[]> => listBackgrounds())

  ipcMain.handle('bg:import', async (e, previous?: unknown): Promise<BackgroundImportPayload> => {
    const win = BrowserWindow.fromWebContents(e.sender) ?? undefined
    const r = await dialog.showOpenDialog(win as BrowserWindow, {
      title: '选择背景图片或视频',
      properties: ['openFile'],
      filters: [{ name: '图片 / 视频', extensions: ['jpg', 'jpeg', 'png', 'webp', 'mp4', 'webm'] }],
    })
    if (r.canceled || r.filePaths.length === 0) return { ok: false, error: '已取消' }
    const src = r.filePaths[0]

    try {
      // 类型与体积校验必须在拷贝之前：超限的文件没有任何理由先落盘
      const info = bgTypeInfo(src)
      if (!info) return { ok: false, error: '不支持的格式（仅 jpg/png/webp/mp4/webm）' }
      const st = await stat(src)
      if (!st.isFile()) return { ok: false, error: '不是文件' }
      if (st.size > MAX_BG_BYTES[info.type]) {
        const cap = Math.round(MAX_BG_BYTES[info.type] / 1024 / 1024)
        return {
          ok: false,
          error: `文件过大（${info.type === 'video' ? '视频' : '图片'}上限 ${cap}MB）`,
        }
      }

      const dir = getBackgroundsDir()
      await mkdir(dir, { recursive: true })
      // 随机文件名：防用户原文件重名覆盖已有背景；扩展名取小写兜底（有 .MP4 之类）
      const ext = extname(src).toLowerCase()
      const file = `bg-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}${ext}`
      await copyFile(src, join(dir, file))

      // 导入成功后清理旧背景素材（若有且合法）。旧文件删除失败不影响本次导入：
      // 只是多占几 MB 磁盘，别让清理失败把成功结果报成错误。
      if (typeof previous === 'string' && previous && previous !== file) {
        if (bgFilenameAllowed(previous)) {
          await rm(join(dir, previous), { force: true }).catch(() => {})
        }
      }
      dlog('[bg] 导入背景素材 %s -> %s', src.slice(-40), file)
      return { ok: true, file }
    } catch (err) {
      dlog('[bg] 导入失败: %o', err)
      return { ok: false, error: '导入失败，请重试' }
    }
  })

  // 「恢复默认」/删除用户素材：清掉当前背景文件。文件可能已不存在（force 吞 ENOENT）。
  // 预设拷贝被删也没关系：bg:list 发现缺失会自动补回来。
  ipcMain.handle('bg:remove', async (_e, file?: unknown): Promise<{ ok: boolean }> => {
    if (typeof file !== 'string' || !bgFilenameAllowed(file)) return { ok: true }
    await rm(join(getBackgroundsDir(), file), { force: true }).catch(() => {})
    return { ok: true }
  })
}
