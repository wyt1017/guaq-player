// 版本检查：读静态站点上的 version.json，有新版本就交给渲染层弹提示。
//
// 四条边界（改之前先确认）：
//  1. **不碰云开发**。清单放在静态站点（Trae 托管）走 CDN 直出，一次检查的成本是
//     几百字节流量、0 资源点。如果改成查 guaq_* 表，每次启动就是一次数据库冷启动
//     （实测约 32 点）—— 5 个用户一个月能把免费额度吃光。
//  2. **一次运行只查一次**。没有定时器、没有轮询、没有失败重试。
//  3. **失败一律静默**。超时 / 404 / 非 JSON / 字段不合法都当作「没有更新」，
//     只写一行 dlog，绝不弹错、绝不阻塞启动。
//  4. **只在系统浏览器打开下载页**。应用内不下载、不落盘、不执行任何文件，
//     交给 shell.openExternal 之前再过一次 https 白名单（见 version.ts）。
import { app, ipcMain, shell } from 'electron'
import { dlog } from './log'
import { compareVersion, normalizeManifest, safeHttpsUrl, type UpdateManifest } from './version'

/**
 * 清单地址。写死为常量而不是读配置：这个地址一旦被改错，全量用户都收不到更新，
 * 所以要改就改代码、走一次发版，而不是让它在某个配置文件里漂着。
 * 本地联调可以用 GUAQ_VERSION_URL 覆盖（只在开发用，打包版不会带这个变量）。
 */
const DEFAULT_VERSION_URL = 'https://guaqplayer.traesite.cn/version.json'
const VERSION_URL = process.env.GUAQ_VERSION_URL?.trim() || DEFAULT_VERSION_URL

const FETCH_TIMEOUT_MS = 8_000

/** 检查结果：当前版本 + 远端清单，渲染层两个都要（横幅要显示「从 x 升到 y」） */
export interface UpdateCheckResult {
  current: string
  latest: UpdateManifest
}

/**
 * 查一次远端清单。没有更新 / 出错 / 数据不可信一律返回 null。
 * 导出是为了让自检和「手动检查」复用同一条代码路径。
 */
export async function checkForUpdate(): Promise<UpdateCheckResult | null> {
  const current = app.getVersion()
  try {
    const res = await fetch(VERSION_URL, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      // 清单必须实时：CDN 缓存住旧版本会让「刚发的版所有人都看不到」
      headers: { 'cache-control': 'no-cache' },
    })
    if (!res.ok) {
      dlog('[update] 检查失败 HTTP', res.status)
      return null
    }
    const latest = normalizeManifest(await res.json())
    if (!latest) {
      dlog('[update] 清单格式不合法，已忽略')
      return null
    }
    if (compareVersion(latest.version, current) <= 0) {
      dlog('[update] 已是最新', current)
      return null
    }
    dlog('[update] 发现新版本', latest.version, '当前', current)
    return { current, latest }
  } catch (e) {
    // 断网、超时、证书问题都会走这里：全部静默，用户不需要知道更新检查失败了
    dlog('[update] 检查异常（静默）:', e)
    return null
  }
}

export function registerUpdateIpc(): void {
  ipcMain.handle('update:check', () => checkForUpdate())

  // 打开下载页：只认 https，其余直接拒绝（渲染层理论上不会传脏值，但防线不在一层）
  ipcMain.handle('update:open', async (_e, raw: unknown) => {
    const url = safeHttpsUrl(raw)
    if (!url) {
      dlog('[update] 拒绝打开非 https 地址')
      return { ok: false, error: '只允许 https 地址' }
    }
    try {
      await shell.openExternal(url)
      dlog('[update] 已交给系统浏览器:', url)
      return { ok: true }
    } catch (e) {
      dlog('[update] 打开下载页失败:', e)
      return { ok: false, error: '无法打开浏览器' }
    }
  })
}
