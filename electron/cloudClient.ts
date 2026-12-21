// 云开发客户端底座：环境配置 + 会话加密存储 + 带自动刷新的请求封装。
//
// 三条边界（改这个文件前先确认）：
//  1. **服务端密钥不进客户端**。环境 API Key 是「可绕过全部数据权限校验」的最高权限凭据，
//     只存在于本机 scripts/ 与 .env.local；客户端只持有用户自己的 access_token，
//     数据能不能读由数据库 RLS 决定。
//  2. **所有云请求走主进程**。生产包是 file:// 加载，渲染层没有域名，
//     云开发的安全来源校验会直接拒；主进程 fetch 不受同源策略约束，也不需要配安全域名。
//  3. **refresh_token 一次性**。云端用后立即作废旧值，所以每次刷新都必须把新的落盘，
//     否则下次冷启动会拿着已失效的令牌去换，表现为「隔天打开就要重新登录」。
import { app, BrowserWindow, safeStorage } from 'electron'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { dlog } from './log'

/**
 * 环境 ID：标识符而非密钥，写进客户端是安全的（它就等于「连哪个环境」）。
 * 需要换环境时用 GUAQ_CLOUD_ENV 覆盖，无需改代码。
 */
export const CLOUD_ENV = process.env.GUAQ_CLOUD_ENV || 'creepy-rodent-d5gdhwg3ib47fc3e3'
export const CLOUD_HOST = `https://${CLOUD_ENV}.api.tcloudbasegateway.com`
/** PostgREST 风格的关系库入口（本环境是 PostgreSQL） */
export const CLOUD_RDB = `${CLOUD_HOST}/v1/rdb/rest`

/** 提前多少毫秒刷新：留出一次往返的余量，避免请求正卡在过期瞬间 */
const REFRESH_AHEAD_MS = 5 * 60 * 1000
const REQUEST_TIMEOUT_MS = 20000

export interface CloudSession {
  accessToken: string
  refreshToken: string
  /** 毫秒时间戳 */
  expiresAt: number
  /** 云开发用户唯一标识（JWT 的 sub），也是 guaq_*.user_id 的取值 */
  uid: string
  username: string
  /**
   * 注册时填的邮箱。
   *
   * 只有 signup 那一步能拿到 —— 平台的 signin 接口只认用户名，返回里没有邮箱，
   * 也没有「查自己资料」的接口（/auth/v1/user 等路径实测 404）。
   * 所以邮箱必须在这里随会话记住，再由 pushProfile 顺手写进 guaq_profiles，
   * 后台才认得出「这一行是谁」。老版本会话文件没有这个字段，缺省即未采集。
   */
  email?: string
}

export interface CloudResult<T = unknown> {
  ok: boolean
  status: number
  data?: T
  /** 面向用户的中文文案（已翻译），可直接进 UI */
  error?: string
  /** 原始错误码，用于调用方做分支判断 */
  code?: string
}

/**
 * 云开发把错误分成两套形状：网关侧是 {code,message}，认证侧是
 * {error,error_code,error_description}。这里统一成一句人话，
 * 避免把英文 error_description 直接甩到登录框里。
 */
const ERROR_TEXT: Record<string, string> = {
  INVALID_USERNAME_OR_PASSWORD: '用户名或密码不正确',
  invalid_username_or_password: '用户名或密码不正确',
  invalid_verification_code: '验证码不正确或已过期',
  invalid_grant: '登录状态已过期，请重新登录',
  rate_limit_exceeded: '操作太频繁，请稍后再试',
  user_not_found: '该用户不存在',
  captcha_required: '需要先完成图形验证码',
  captcha_invalid: '图形验证码不正确，请重新输入',
  invalid_captcha: '图形验证码不正确，请重新输入',
  captcha_expired: '图形验证码已过期，请点击图片刷新',
  captcha_used: '图形验证码已使用，请点击图片刷新',
  invalid_status: '尝试次数过多，账号已被暂时锁定，请稍后再试',
  weak_password: '密码强度不足，请换一个更复杂的密码',
  'user already exists': '该邮箱已注册，请直接登录',
}
const ERROR_TEXT_FALLBACK = '操作失败，请稍后重试'

function translateError(raw: string, code: string): string {
  const byCode = ERROR_TEXT[code] ?? ERROR_TEXT[code.toLowerCase()]
  if (byCode) return byCode
  const lower = raw.toLowerCase()
  if (lower.includes('already') || lower.includes('exists')) return '该账号或邮箱已被注册'
  // 图形验证码的报错要按「平台原始描述」判：实测验图失败会回
  // { code: "INVALID_ARGUMENT", error: "invalid_argument", error_description: "captcha does not match" }，
  // 按 code 查表会漏掉；描述里也可能是中文「需要完成图片验证码验证」。
  if (
    lower.includes('captcha') ||
    lower.includes('图片验证码') ||
    lower.includes('图形验证码') ||
    lower.includes('人机验证')
  ) {
    if (lower.includes('required') || lower.includes('需要') || lower.includes('请先')) {
      return '需要先完成图形验证码'
    }
    if (lower.includes('expired') || lower.includes('过期'))
      return '图形验证码已过期，请点击图片刷新'
    if (lower.includes('used') || lower.includes('已使用') || lower.includes('已被使用')) {
      return '图形验证码已使用，请点击图片刷新'
    }
    return '图形验证码不正确，请重新输入'
  }
  if (lower.includes('verification') || lower.includes('code error')) return '验证码不正确或已过期'
  if (lower.includes('rate') || lower.includes('too many') || lower.includes('frequency')) {
    return '操作太频繁，请稍后再试'
  }
  if (lower.includes('password')) return '用户名或密码不正确'
  if (lower.includes('smtp') || lower.includes('mail'))
    return '验证邮件发送失败，请检查发件邮箱配置'
  return ERROR_TEXT_FALLBACK
}

interface RawErrorShape {
  code?: string
  message?: string
  error?: string
  error_code?: number
  error_description?: string
}

function parseError(
  json: RawErrorShape | null,
  text: string,
  status: number,
): { error: string; code: string } {
  const code = String(json?.code || json?.error || '')
  const raw = String(json?.error_description || json?.message || json?.error || text || '')
  // 501 只出现在「纯用户名密码注册」这种已知不支持的能力上，给一句能懂的话
  if (status === 501)
    return { error: '该接口暂不支持此操作（平台限制）', code: code || 'UNIMPLEMENTED' }
  return { error: translateError(raw, code), code: code || `HTTP_${status}` }
}

// ── 会话持久化 ────────────────────────────────────────────────────────
// 用 safeStorage（Windows 走 DPAPI，绑定当前系统账户）加密再落盘：
// 播放器目录里的明文 token 等于把账号交给任何能读文件的人。
// 首字节做格式标记：0x01 = 系统加密，0x00 = 明文 JSON（仅当系统不支持加密时降级）。

let cached: CloudSession | null = null
let loaded = false

/** 惰性求值：main.ts 在 import 之后才 setPath('userData')，模块顶层固化会拿错目录 */
function sessionFile(): string {
  return join(app.getPath('userData'), 'cloud', 'session.bin')
}

function encAvailable(): boolean {
  try {
    return safeStorage.isEncryptionAvailable()
  } catch {
    return false
  }
}

function persist(session: CloudSession): void {
  try {
    const file = sessionFile()
    mkdirSync(dirname(file), { recursive: true })
    const json = Buffer.from(JSON.stringify(session), 'utf8')
    let payload: Buffer
    if (encAvailable()) {
      payload = Buffer.concat([Buffer.from([1]), safeStorage.encryptString(json.toString('utf8'))])
    } else {
      payload = Buffer.concat([Buffer.from([0]), json])
      dlog('[cloud] 系统加密不可用，会话以明文保存（仅本机）')
    }
    writeFileSync(file, payload)
  } catch (e) {
    // 存不下不该让登录失败：内存里仍有会话，本次运行可用
    dlog('[cloud] 会话落盘失败:', e)
  }
}

function readFromDisk(): CloudSession | null {
  try {
    const file = sessionFile()
    if (!existsSync(file)) return null
    const buf = readFileSync(file)
    if (buf.length < 2) return null
    const flag = buf[0]
    const body = buf.subarray(1)
    const json = flag === 1 ? safeStorage.decryptString(body) : body.toString('utf8')
    const parsed = JSON.parse(json) as CloudSession
    if (!parsed?.accessToken || !parsed?.uid) return null
    return parsed
  } catch (e) {
    // 换了系统账户、DPAPI 解不开、文件被改坏：一律当成未登录，由用户重新登录
    dlog('[cloud] 会话读取失败，按未登录处理:', e)
    return null
  }
}

export function getSession(): CloudSession | null {
  if (!loaded) {
    loaded = true
    cached = readFromDisk()
  }
  return cached
}

// ── 设备标识 ─────────────────────────────────────────────────────────
// 认证接口可带 x-device-id（平台文档：客户端随机生成并缓存，与登录账号数等风控有关）。
// 不是凭据，不参与鉴权，只用来给平台侧风控一个稳定的设备维度。

let deviceIdCache: string | null = null

export function deviceId(): string {
  if (deviceIdCache) return deviceIdCache
  const file = join(app.getPath('userData'), 'cloud', 'device-id')
  try {
    if (existsSync(file)) {
      const hit = readFileSync(file, 'utf8').trim()
      if (hit) {
        deviceIdCache = hit
        return hit
      }
    }
  } catch (e) {
    dlog('[cloud] 设备标识读取失败，重新生成:', e)
  }
  const next = randomUUID()
  deviceIdCache = next
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, next, 'utf8')
  } catch (e) {
    // 存不下不阻断登录：本次运行用内存里的这个值
    dlog('[cloud] 设备标识落盘失败（仅本次运行有效）:', e)
  }
  return next
}

export function setSession(session: CloudSession): void {
  cached = session
  loaded = true
  persist(session)
}

/**
 * 通知渲染层「会话已经没了」。
 *
 * 这个通道是必须的：清会话发生在主进程，而渲染层的登录态是它自己的一份拷贝。
 * 没有通知时，令牌失效后界面仍然显示「已登录」，用户点任何按钮都只得到
 * 「请先登录」—— 卡在那儿既回不到登录页，也做不了事。
 *
 * @param silent 主动登出时为 true：那条路径由渲染层自己负责切仓 + 重载，
 *   再发一次通知会多触发一次整页刷新。
 */
function notifySignedOut(reason: string, silent: boolean): void {
  if (silent) return
  for (const w of BrowserWindow.getAllWindows()) {
    try {
      w.webContents.send('cloud:signed-out', reason)
    } catch {
      /* 窗口正在销毁：忽略 */
    }
  }
}

export function clearSession(opts: { silent?: boolean; reason?: string } = {}): void {
  cached = null
  loaded = true
  try {
    const file = sessionFile()
    if (existsSync(file)) unlinkSync(file)
  } catch (e) {
    dlog('[cloud] 删除会话文件失败:', e)
  }
  notifySignedOut(opts.reason ?? '登录状态已失效，请重新登录', opts.silent === true)
}

// ── 令牌刷新 ──────────────────────────────────────────────────────────

let refreshing: Promise<CloudSession | null> | null = null

/**
 * 用 refresh_token 换新令牌，并把新的 refresh_token 落盘。
 *
 * 并发去重是必须的：启动时「拉资料」和「上报今日时长」会同时触发，
 * 而 refresh_token 一次性 —— 两个并发刷新必然有一个拿着已作废的旧值失败，
 * 表现为随机被登出。所以同一时刻只允许一次刷新，其余调用方一起 await 同一个 Promise。
 */
export function refreshSession(): Promise<CloudSession | null> {
  if (refreshing) return refreshing
  const current = getSession()
  if (!current) return Promise.resolve(null)

  refreshing = (async () => {
    try {
      const res = await fetch(`${CLOUD_HOST}/auth/v1/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'refresh_token',
          refresh_token: current.refreshToken,
          client_id: CLOUD_ENV,
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
      const text = await res.text()
      let json: {
        access_token?: string
        refresh_token?: string
        expires_in?: number
        sub?: string
      } | null = null
      try {
        json = JSON.parse(text)
      } catch {
        /* 非 JSON：交给下面统一判失败 */
      }
      if (res.status !== 200 || !json?.access_token || !json?.refresh_token) {
        // 只有「凭证真的失效」才清会话：400/401 表示 refresh_token 过期或已被作废，
        // 留着也没用，留着反而会一直重试。
        //
        // 403 / 429 / 5xx 一律**保留**会话 —— 那是服务端侧的问题，最典型的场景是
        // 云开发资源点用尽后环境被停服（返回 403/429）。这时清掉会话的后果是：
        // 用户下次启动直接掉回登录门，而登录同样失败 → **连本地听歌都用不了**。
        // 听歌取源完全走本地主进程，跟云端一点关系没有，不该被一个统计同步拖下水。
        // 保留会话后，表现为「播放一切正常，只是同步静默失败」，等额度恢复自动好。
        const fatal = res.status === 400 || res.status === 401
        dlog(
          `[cloud] 刷新失败(status=${res.status})，${fatal ? '清空' : '保留'}会话:`,
          text.slice(0, 160),
        )
        if (fatal) clearSession()
        return null
      }
      const next: CloudSession = {
        accessToken: json.access_token,
        // 旧的 refresh_token 此刻已作废，必须换成新的
        refreshToken: json.refresh_token,
        expiresAt: Date.now() + (json.expires_in ?? 7200) * 1000,
        uid: json.sub || current.uid,
        username: current.username,
        // 刷新接口同样不回邮箱：漏了这个字段，两小时后第一次刷新就把邮箱丢了
        email: current.email,
      }
      setSession(next)
      dlog('[cloud] 令牌已刷新，有效期至', new Date(next.expiresAt).toISOString())
      return next
    } catch (e) {
      // 网络问题不清会话：用户可能只是断网，下次还能刷
      dlog('[cloud] 刷新异常（保留会话）:', e)
      return null
    } finally {
      refreshing = null
    }
  })()
  return refreshing
}

/** 拿到一个可用的 access_token；过期则先刷新。返回 null 表示需要重新登录 */
export async function ensureAccessToken(): Promise<string | null> {
  const session = getSession()
  if (!session) return null
  if (session.expiresAt - Date.now() > REFRESH_AHEAD_MS) return session.accessToken
  const next = await refreshSession()
  return next?.accessToken ?? null
}

// ── 请求封装 ──────────────────────────────────────────────────────────

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'
  body?: unknown
  headers?: Record<string, string>
  /** user = 带用户令牌（数据读写 / 认证之外的业务接口） */
  auth?: 'none' | 'user'
  timeoutMs?: number
}

/**
 * 统一请求入口。失败一律归一化成 CloudResult，不抛异常 ——
 * 调用方（IPC handler）需要把结果原样交给渲染层，抛异常会变成
 * "Error invoking remote method" 这种没法在 UI 里展示的文案。
 */
export async function cloudRequest<T = unknown>(
  path: string,
  opts: RequestOptions = {},
): Promise<CloudResult<T>> {
  const { method = 'GET', body, headers = {}, auth = 'none', timeoutMs = REQUEST_TIMEOUT_MS } = opts
  const finalHeaders: Record<string, string> = { ...headers }

  if (auth === 'user') {
    const token = await ensureAccessToken()
    if (!token) return { ok: false, status: 401, code: 'NO_SESSION', error: '请先登录' }
    finalHeaders.authorization = `Bearer ${token}`
  }
  if (body !== undefined) finalHeaders['content-type'] = 'application/json'

  try {
    const res = await fetch(`${CLOUD_HOST}${path}`, {
      method,
      headers: finalHeaders,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const text = await res.text()
    let json: unknown = null
    if (text) {
      try {
        json = JSON.parse(text)
      } catch {
        /* PostgREST 的 204 无正文、错误可能非 JSON，保持 null */
      }
    }
    if (res.status >= 200 && res.status < 300) {
      return { ok: true, status: res.status, data: json as T }
    }
    const { error, code } = parseError(json as RawErrorShape | null, text, res.status)
    dlog('[cloud] 请求失败', method, path, res.status, code)
    // 用户令牌失效（被后台踢下线 / 刷新也救不回来）：清会话，让界面回到登录态
    if (res.status === 401 && auth === 'user') clearSession()
    return { ok: false, status: res.status, error, code }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    const timeout = msg.includes('timeout') || msg.includes('aborted')
    dlog('[cloud] 请求异常', method, path, msg)
    return {
      ok: false,
      status: 0,
      code: timeout ? 'TIMEOUT' : 'NETWORK',
      error: timeout ? '网络超时，请检查网络后重试' : '网络不可用，请检查网络',
    }
  }
}
