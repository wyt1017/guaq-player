// 版本判定纯函数层（零 Electron / 零 DOM / 零 IO）。
//
// 单独成文件的两个理由：
//  ① 能被 scripts/update-verify.mjs 用 esbuild 直接打出来做自检 ——
//     不必为了测一个版本比较函数去启动 Electron（同 miniGeometry.ts 的做法）；
//  ② 清单来自公网，字段全是**不可信输入**，「什么样算合法」必须只有一处定义。
//     任何一处放松（比如允许 http、允许空 url）都会变成客户端的安全口子。
//
// 与云开发完全无关：这份 JSON 放在静态站点（Trae 托管）走 CDN 直出，
// 每次检查都不产生任何数据库唤醒，所以不消耗云开发资源点。

/** 版本清单（与静态站点 version.json 同形） */
export interface UpdateManifest {
  version: string
  notes: string
  url: string
  mirror: string
  publishedAt: string
  force: boolean
}

/** 更新说明的长度上限：清单只有几百字节，超过这个长度一律视为脏数据 */
const MAX_NOTES = 800

/** 允许的版本号形态：1 / 1.2 / 1.2.3 / 1.2.3.4，最多四段 */
const VERSION_RE = /^\d+(\.\d+){0,3}$/

/**
 * 解析版本号成数字段。
 *
 * **必须按段比较数字，不能比字符串**：`'1.9.0' > '1.10.0'` 在字符串比较下为 true，
 * 那会让 1.10.0 发不出去（老用户永远看不到提示）。这条由 update-verify 把守。
 *
 * 容忍前缀 `v`（tag 常见的写法）与首尾空格；其余一律返回 null。
 */
export function parseVersion(v: unknown): number[] | null {
  if (typeof v !== 'string') return null
  const s = v.trim().replace(/^v/i, '')
  if (!VERSION_RE.test(s)) return null
  const parts = s.split('.').map((n) => Number(n))
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return null
  return parts
}

/**
 * 比较两个版本：a > b 返回 1，a < b 返回 -1，相等或任一方非法返回 0。
 * 缺段按 0 补齐（1.13 == 1.13.0），这样 tag 写 `v1.13` 也不会误判。
 */
export function compareVersion(a: unknown, b: unknown): number {
  const pa = parseVersion(a)
  const pb = parseVersion(b)
  if (!pa || !pb) return 0
  const len = Math.max(pa.length, pb.length)
  for (let i = 0; i < len; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (d !== 0) return d > 0 ? 1 : -1
  }
  return 0
}

/**
 * 只放行 https 绝对地址，其余（http / file: / javascript: / 相对路径）一律返回空串。
 *
 * 为什么卡这么死：这个地址最终会交给 shell.openExternal ——
 * 相对路径没有意义，`file:` 会打开本地文件，`javascript:` 在个别平台上有执行风险。
 * 清单是公网内容，一旦站点被替换，这里就是唯一的防线。
 */
export function safeHttpsUrl(u: unknown): string {
  if (typeof u !== 'string') return ''
  const s = u.trim()
  if (!s) return ''
  try {
    const p = new URL(s)
    return p.protocol === 'https:' ? p.toString() : ''
  } catch {
    return ''
  }
}

/**
 * 校验并规整清单。返回 null 表示「这份清单不可用」，调用方必须当作没有更新。
 *
 * 严格程度是有意的：缺 version、url 非 https、force 不是布尔……
 * 一律整份丢弃，而不是「能用的部分先用」。宁可这次不提示，
 * 也不能拿着半份脏数据去拼一个下载按钮。
 */
export function normalizeManifest(raw: unknown): UpdateManifest | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>

  const version = typeof o.version === 'string' ? o.version.trim() : ''
  if (!parseVersion(version)) return null

  const url = safeHttpsUrl(o.url)
  if (!url) return null

  const notes = typeof o.notes === 'string' ? o.notes.slice(0, MAX_NOTES) : ''
  const mirror = safeHttpsUrl(o.mirror)
  const publishedAt = typeof o.publishedAt === 'string' ? o.publishedAt.trim() : ''
  const force = o.force === true

  return { version, notes, url, mirror, publishedAt, force }
}
