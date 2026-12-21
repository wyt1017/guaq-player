// 浏览器端云客户端（Web 预览 / 纯网页部署）。
//
// 为什么不复用 electron/cloudClient.ts：那边依赖 safeStorage / app.getPath，
// 只能跑在主进程。这里是同一协议的另一侧实现 —— **端点、请求体、upsert 语义、
// 错误码必须与 electron/cloudAuth.ts / electron/cloudSync.ts 保持一致**，
// 改任一侧都要同步另一侧。
//
// 与桌面端的差异（有意为之）：
//  1. 令牌只能存 localStorage。浏览器没有 DPAPI，也没有「令牌不出进程」的隔离，
//     这是 Web 形态固有的弱安全模型；因此桌面端始终优先 —— cloudBridge() 只在
//     window.guaq.cloud 不存在时才回落到这里。
//  2. 请求直接由浏览器发出（主进程 fetch 不受同源限制，浏览器受 CORS 约束）。
//     实测网关会按 Origin 回传 Access-Control-Allow-Origin；若部署到新域名后被拒，
//     需要在云开发控制台把该域名加入安全域名。
import type { CloudBridge } from './cloud'

/** 环境 ID（标识符而非密钥，写进客户端是安全的） */
const CLOUD_ENV = 'creepy-rodent-d5gdhwg3ib47fc3e3'
const CLOUD_HOST = `https://${CLOUD_ENV}.api.tcloudbasegateway.com`
/**
 * 浏览器直连网关受 CORS 约束，而网关的 Access-Control-Allow-Headers 白名单里
 * 没有 x-captcha-token —— 带图形验证码令牌的请求会在预检阶段被拦（表现为
 * 「网络不可用」）。dev 预览改走 Vite 同源代理 /api/cloud（见 vite.config.ts
 * cloudProxyPlugin）；正式网页部署若直连失败，同样需要在站点侧配一条同源反代。
 */
// 同 useCloudSync 的 AUTO_PUSH：本项目没引 vite/client 类型，用断言把 import.meta.env 取出来。
const IS_DEV = (import.meta as unknown as { env: { DEV: boolean } }).env.DEV
const CLOUD_BASE = IS_DEV ? '/api/cloud' : CLOUD_HOST
/** 提前多少毫秒刷新：留出一次往返余量 */
const REFRESH_AHEAD_MS = 5 * 60 * 1000
const REQUEST_TIMEOUT_MS = 20000

/** 本地会话（含令牌）：只在 web 客户端内部使用，对外只暴露 GuaqCloudSessionInfo */
interface WebSession {
  accessToken: string
  refreshToken: string
  /** 毫秒时间戳 */
  expiresAt: number
  uid: string
  username: string
  /** 注册时填的邮箱：登录接口不回邮箱，只有 signup 那一步能拿到 */
  email?: string
}

interface CloudResult<T = unknown> {
  ok: boolean
  status: number
  data?: T
  error?: string
  code?: string
}

/** 与主进程 cloudClient 的错误翻译保持同一套文案 */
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

function translateError(raw: string, code: string): string {
  const byCode = ERROR_TEXT[code] ?? ERROR_TEXT[code.toLowerCase()]
  if (byCode) return byCode
  const lower = raw.toLowerCase()
  if (lower.includes('already') || lower.includes('exists')) return '该账号或邮箱已被注册'
  // 与主进程 cloudClient.translateError 同口径：验图失败实测回
  // { code: "INVALID_ARGUMENT", error_description: "captcha does not match" }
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
  return '操作失败，请稍后重试'
}

interface RawErrorShape {
  code?: string
  message?: string
  error?: string
  error_description?: string
}

function parseError(
  json: RawErrorShape | null,
  text: string,
  status: number,
): { error: string; code: string } {
  const code = String(json?.code || json?.error || '')
  const raw = String(json?.error_description || json?.message || json?.error || text || '')
  if (status === 501)
    return { error: '该接口暂不支持此操作（平台限制）', code: code || 'UNIMPLEMENTED' }
  return { error: translateError(raw, code), code: code || `HTTP_${status}` }
}

// ── 会话持久化 ────────────────────────────────────────────────────────
// key 不带账号作用域：令牌是「这台浏览器连哪个账号」的凭据，不是某个账号的数据；
// 带 @uid 会在切换账号时把旧凭据留在另一个桶里。
const SESSION_KEY = 'guaq.cloud.session'

let cached: WebSession | null = null
let loaded = false

const signedOutListeners = new Set<(reason: string) => void>()

function loadSession(): WebSession | null {
  if (loaded) return cached
  loaded = true
  try {
    const raw = localStorage.getItem(SESSION_KEY)
    if (!raw) return null
    const s = JSON.parse(raw) as WebSession
    if (!s?.accessToken || !s?.refreshToken || !s?.uid) return null
    cached = s
    return s
  } catch {
    // 隐私模式 / 存储被禁：按未登录处理，不影响按钮点击后的报错
    return null
  }
}

function persistSession(s: WebSession): void {
  cached = s
  loaded = true
  try {
    localStorage.setItem(SESSION_KEY, JSON.stringify(s))
  } catch {
    // 存不下不该让登录失败：本次会话在内存里仍然可用
  }
}

/**
 * 清会话并通知订阅方。
 * @param silent 主动登出时为 true：渲染层自己会切仓 + 整页重载，再通知会多刷一遍。
 */
function clearSession(opts: { silent?: boolean; reason?: string } = {}): void {
  cached = null
  loaded = true
  try {
    localStorage.removeItem(SESSION_KEY)
  } catch {
    /* 存储被禁：内存态已清空 */
  }
  if (opts.silent === true) return
  const reason = opts.reason ?? '登录状态已失效，请重新登录'
  signedOutListeners.forEach((cb) => {
    try {
      cb(reason)
    } catch {
      /* 某个订阅方出错不能影响其它订阅方 */
    }
  })
}

// ── 令牌刷新 ──────────────────────────────────────────────────────────

let refreshing: Promise<WebSession | null> | null = null

/**
 * 用 refresh_token 换新令牌并立即落盘。
 * refresh_token 一次性，并发去重是必须的：同时发起两次刷新时，
 * 后一次会拿着已被作废的旧值失败，表现为随机被登出。
 */
function refreshSession(): Promise<WebSession | null> {
  if (refreshing) return refreshing
  const current = loadSession()
  if (!current) return Promise.resolve(null)

  refreshing = (async () => {
    try {
      const res = await fetch(`${CLOUD_BASE}/auth/v1/token`, {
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
        clearSession()
        return null
      }
      const next: WebSession = {
        accessToken: json.access_token,
        // 旧的 refresh_token 此刻已作废，必须换成新的
        refreshToken: json.refresh_token,
        expiresAt: Date.now() + (json.expires_in ?? 7200) * 1000,
        uid: json.sub || current.uid,
        username: current.username,
        // 刷新不回邮箱：不带上就会在第一次刷新后丢掉
        email: current.email,
      }
      persistSession(next)
      return next
    } catch {
      // 网络问题不清会话：用户可能只是断网，下次还能刷
      return null
    } finally {
      refreshing = null
    }
  })()
  return refreshing
}

/** 拿到可用的 access_token；过期先刷新。返回 null 表示需要重新登录 */
async function ensureAccessToken(): Promise<string | null> {
  const session = loadSession()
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
  auth?: 'none' | 'user'
  timeoutMs?: number
}

/** 统一请求入口：失败一律归一化成 CloudResult，不抛异常（调用方直接展示 error） */
async function cloudRequest<T = unknown>(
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

  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(`${CLOUD_BASE}${path}`, {
      method,
      headers: finalHeaders,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ctrl.signal,
    })
    const text = await res.text()
    let json: unknown = null
    if (text) {
      try {
        json = JSON.parse(text)
      } catch {
        /* 204 无正文、错误可能非 JSON */
      }
    }
    if (res.status >= 200 && res.status < 300) {
      return { ok: true, status: res.status, data: json as T }
    }
    const { error, code } = parseError(json as RawErrorShape | null, text, res.status)
    // 用户令牌失效：清会话并通知渲染层回到登录态
    if (res.status === 401 && auth === 'user') clearSession()
    return { ok: false, status: res.status, error, code }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    const timeout = msg.includes('timeout') || msg.includes('aborted')
    return {
      ok: false,
      status: 0,
      code: timeout ? 'TIMEOUT' : 'NETWORK',
      error: timeout ? '网络超时，请检查网络后重试' : '网络不可用，请检查网络',
    }
  } finally {
    clearTimeout(timer)
  }
}

// ── 设备标识 ──────────────────────────────────────────────────────────
// 与桌面端 electron/cloudClient.ts 同口径：随机生成一次、缓存在本机，
// 认证请求带上 x-device-id（平台风控用的设备维度，不是凭据）。
const DEVICE_KEY = 'guaq.cloud.device-id'
let cachedDeviceId: string | null = null

function deviceId(): string {
  if (cachedDeviceId) return cachedDeviceId
  const fresh = () =>
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `web-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
  try {
    const hit = localStorage.getItem(DEVICE_KEY)
    if (hit) {
      cachedDeviceId = hit
      return hit
    }
    cachedDeviceId = fresh()
    localStorage.setItem(DEVICE_KEY, cachedDeviceId)
  } catch {
    // 隐私模式 / 存储被禁：本次运行用内存里的值即可
    cachedDeviceId = fresh()
  }
  return cachedDeviceId
}

function authHeaders(captchaToken?: string): Record<string, string> {
  const headers: Record<string, string> = { 'x-device-id': deviceId() }
  if (captchaToken) headers['x-captcha-token'] = captchaToken
  return headers
}

// ── 账号 ──────────────────────────────────────────────────────────────

function sessionInfo(): GuaqCloudSessionInfo {
  const s = loadSession()
  if (!s) return { loggedIn: false }
  return {
    loggedIn: true,
    uid: s.uid,
    username: s.username,
    email: s.email,
    expiresAt: s.expiresAt,
  }
}

interface TokenResponse {
  access_token?: string
  refresh_token?: string
  expires_in?: number
  sub?: string
}

/** 落地会话；缺字段按失败处理，绝不存半个会话 */
function adoptToken(json: TokenResponse | undefined, username: string, email?: string) {
  if (!json?.access_token || !json.refresh_token || !json.sub) {
    clearSession()
    return { ok: false as const, error: '登录响应缺少令牌字段', code: 'BAD_TOKEN' }
  }
  const prev = loadSession()
  const session: WebSession = {
    accessToken: json.access_token,
    refreshToken: json.refresh_token,
    expiresAt: Date.now() + (json.expires_in ?? 7200) * 1000,
    uid: json.sub,
    username,
    // 登录接口传不进邮箱，但同一 uid 重新落地时不能把已记下的邮箱抹掉
    email: email ?? (prev && prev.uid === json.sub ? prev.email : undefined),
  }
  persistSession(session)
  return { ok: true as const, session: sessionInfo() }
}

/** 与主进程一致：平台真实规则是「小写字母开头 + 5~24 位，总长 6~25」 */
const USERNAME_RE = /^[a-z][0-9a-z_-]{5,24}$/

async function sendCode(email: string, captchaToken?: string, target: 'ANY' | 'USER' = 'ANY') {
  const res = await cloudRequest<{
    verification_id?: string
    expires_in?: number
    is_user?: boolean
  }>('/auth/v1/verification', {
    method: 'POST',
    body: { email, target },
    headers: authHeaders(captchaToken),
  })
  if (!res.ok || !res.data?.verification_id) {
    return { ok: false as const, error: res.error ?? '验证码发送失败', code: res.code }
  }
  return {
    ok: true as const,
    verificationId: res.data.verification_id,
    expiresIn: res.data.expires_in ?? 600,
    isUser: res.data.is_user === true,
  }
}

async function verifyCode(verificationId: string, code: string, captchaToken?: string) {
  const res = await cloudRequest<{ verification_token?: string }>('/auth/v1/verification/verify', {
    method: 'POST',
    body: { verification_id: verificationId, verification_code: code },
    headers: authHeaders(captchaToken),
  })
  if (!res.ok || !res.data?.verification_token) {
    return { ok: false as const, error: res.error ?? '验证码校验失败', code: res.code }
  }
  return { ok: true as const, verificationToken: res.data.verification_token }
}

/** 取一张图形验证码（与桌面端 cloudAuth.getCaptcha 同口径） */
async function getCaptcha() {
  const res = await cloudRequest<{
    data?: string
    type?: string
    token?: string
    expires_in?: number
  }>('/auth/v1/captcha/data', { method: 'POST', body: {}, headers: { 'x-device-id': deviceId() } })
  if (!res.ok || !res.data?.data || !res.data.token) {
    return { ok: false as const, error: res.error ?? '图形验证码加载失败', code: res.code }
  }
  return {
    ok: true as const,
    image: res.data.data,
    token: res.data.token,
    expiresIn: res.data.expires_in ?? 300,
  }
}

/** 校验图形验证码，换 captcha_token（默认 300 秒，供 x-captcha-token 使用） */
async function verifyCaptcha(token: string, key: string) {
  if (!token || !key) {
    return { ok: false as const, error: '请输入图中的字符', code: 'BAD_CAPTCHA' }
  }
  const res = await cloudRequest<{ captcha_token?: string; expires_in?: number }>(
    '/auth/v1/captcha/data/verify',
    { method: 'POST', body: { token, key }, headers: { 'x-device-id': deviceId() } },
  )
  if (!res.ok || !res.data?.captcha_token) {
    return { ok: false as const, error: res.error ?? '图形验证码校验失败', code: res.code }
  }
  return {
    ok: true as const,
    captchaToken: res.data.captcha_token,
    expiresIn: res.data.expires_in ?? 300,
  }
}

async function signUp(args: {
  email: string
  verificationToken: string
  username: string
  password: string
  captchaToken?: string
}) {
  if (!USERNAME_RE.test(args.username)) {
    return {
      ok: false,
      error: '用户名需小写字母开头、共 6-25 位，只能含 a-z 0-9 _ -',
      code: 'BAD_USERNAME',
    }
  }
  const res = await cloudRequest<TokenResponse>('/auth/v1/signup', {
    method: 'POST',
    body: {
      email: args.email,
      verification_token: args.verificationToken,
      username: args.username,
      password: args.password,
    },
    headers: authHeaders(args.captchaToken),
  })
  if (!res.ok) return { ok: false, error: res.error, code: res.code }
  // 注册是唯一能拿到邮箱的时刻，落进会话供 pushProfile 上报给后台
  const adopted = adoptToken(res.data, args.username, args.email.trim())
  return adopted.ok ? { ok: true, session: adopted.session } : { ok: false, error: adopted.error }
}

async function signIn(args: { username: string; password: string; captchaToken?: string }) {
  const res = await cloudRequest<TokenResponse>('/auth/v1/signin', {
    method: 'POST',
    body: { username: args.username, password: args.password, client_id: CLOUD_ENV },
    headers: authHeaders(args.captchaToken),
  })
  if (!res.ok) return { ok: false, error: res.error, code: res.code }
  const adopted = adoptToken(res.data, args.username)
  return adopted.ok ? { ok: true, session: adopted.session } : { ok: false, error: adopted.error }
}

/** 找回密码：用邮箱验证码换来的 verification_token 直接设新密码（与桌面端 cloudAuth 同口径） */
async function resetPassword(args: {
  email: string
  newPassword: string
  verificationToken: string
  captchaToken?: string
}) {
  const res = await cloudRequest('/auth/v1/reset', {
    method: 'POST',
    body: {
      email: args.email,
      new_password: args.newPassword,
      verification_token: args.verificationToken,
    },
    headers: authHeaders(args.captchaToken),
  })
  if (!res.ok) {
    // 平台对无效/过期的 verification_token 回 404 "Username or password incorrect."，
    // 重置场景下单独改写，避免误导用户以为用户名或密码错
    if (res.status === 404) {
      return { ok: false, error: '验证已失效，请重新获取邮箱验证码', code: res.code }
    }
    return { ok: false, error: res.error, code: res.code }
  }
  return { ok: true }
}

// ── 数据同步（字段清洗与 electron/cloudSync.ts 同口径） ────────────────

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/
const UPSERT_HEADERS = { prefer: 'resolution=merge-duplicates,return=minimal' }

function currentUid(): string | null {
  return loadSession()?.uid ?? null
}

function cleanRow(row: Partial<GuaqCloudDailyRow> | undefined): GuaqCloudDailyRow | null {
  if (!row || typeof row.day !== 'string' || !DAY_RE.test(row.day)) return null
  return {
    day: row.day,
    seconds: Math.max(0, Math.round(Number(row.seconds) || 0)),
    plays: Math.max(0, Math.round(Number(row.plays) || 0)),
    songs: Math.max(0, Math.round(Number(row.songs) || 0)),
    hours:
      Array.isArray(row.hours) && row.hours.length === 24
        ? row.hours.map((n) => Math.max(0, Math.round(Number(n) || 0)))
        : [],
  }
}

async function pushDaily(row: GuaqCloudDailyRow): Promise<GuaqCloudResult> {
  const uid = currentUid()
  if (!uid) return { ok: false, status: 401, code: 'NO_SESSION', error: '请先登录' }
  const clean = cleanRow(row)
  if (!clean) return { ok: false, status: 0, code: 'BAD_DAY', error: '日期格式不正确' }
  return cloudRequest('/v1/rdb/rest/guaq_daily?on_conflict=user_id,day', {
    method: 'POST',
    auth: 'user',
    headers: UPSERT_HEADERS,
    body: {
      user_id: uid,
      ...clean,
      // updated_at 显式带上：upsert 的 UPDATE 分支不会刷新 default now()
      updated_at: new Date().toISOString(),
    },
  })
}

const BACKFILL_CHUNK = 50

async function backfillDaily(
  rows: GuaqCloudDailyRow[],
): Promise<GuaqCloudResult<{ uploaded: number }>> {
  const uid = currentUid()
  if (!uid) return { ok: false, status: 401, code: 'NO_SESSION', error: '请先登录' }

  const clean: GuaqCloudDailyRow[] = []
  for (const r of Array.isArray(rows) ? rows : []) {
    const c = cleanRow(r)
    if (c) clean.push(c)
  }
  if (clean.length === 0) return { ok: true, status: 200, data: { uploaded: 0 } }

  const stamp = new Date().toISOString()
  let uploaded = 0
  for (let i = 0; i < clean.length; i += BACKFILL_CHUNK) {
    // 显式列出列名：多传一个未知列会让整批 400
    const chunk = clean.slice(i, i + BACKFILL_CHUNK).map((r) => ({
      user_id: uid,
      day: r.day,
      seconds: r.seconds,
      plays: r.plays,
      songs: r.songs,
      hours: r.hours,
      updated_at: stamp,
    }))
    const res = await cloudRequest('/v1/rdb/rest/guaq_daily?on_conflict=user_id,day', {
      method: 'POST',
      auth: 'user',
      headers: UPSERT_HEADERS,
      body: chunk,
    })
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        code: res.code,
        error: `回填中断（已上传 ${uploaded} 天）：${res.error ?? '未知错误'}`,
      }
    }
    uploaded += chunk.length
  }
  return { ok: true, status: 200, data: { uploaded } }
}

async function pushBlob(blob: {
  favorites?: unknown
  playlists?: unknown
  prefs?: unknown
}): Promise<GuaqCloudResult> {
  const uid = currentUid()
  if (!uid) return { ok: false, status: 401, code: 'NO_SESSION', error: '请先登录' }
  return cloudRequest('/v1/rdb/rest/guaq_blobs?on_conflict=user_id', {
    method: 'POST',
    auth: 'user',
    headers: UPSERT_HEADERS,
    body: {
      user_id: uid,
      favorites: blob.favorites ?? [],
      playlists: blob.playlists ?? [],
      prefs: blob.prefs ?? {},
      updated_at: new Date().toISOString(),
    },
  })
}

async function pushProfile(patch: GuaqCloudProfilePatch = {}): Promise<GuaqCloudResult> {
  const uid = currentUid()
  if (!uid) return { ok: false, status: 401, code: 'NO_SESSION', error: '请先登录' }
  const body: Record<string, unknown> = { user_id: uid, last_active_at: new Date().toISOString() }
  // 邮箱来自会话（只有注册那步能拿到）；没有就不写，避免把云端已有邮箱清空
  const email = loadSession()?.email
  if (email) body.email = email
  if (patch.nickname !== undefined) body.nickname = patch.nickname
  // counts 来自渲染层本地状态：夹一道非负整数，避免脏值污染统计
  if (patch.favoritesCount !== undefined) {
    body.favorites_count = Math.max(0, Math.round(Number(patch.favoritesCount) || 0))
  }
  if (patch.playlistsCount !== undefined) {
    body.playlists_count = Math.max(0, Math.round(Number(patch.playlistsCount) || 0))
  }
  return cloudRequest('/v1/rdb/rest/guaq_profiles?on_conflict=user_id', {
    method: 'POST',
    auth: 'user',
    headers: UPSERT_HEADERS,
    body,
  })
}

async function pullAll(dayLimit = 400): Promise<GuaqCloudResult<GuaqCloudPull>> {
  const uid = currentUid()
  if (!uid) return { ok: false, status: 401, code: 'NO_SESSION', error: '请先登录' }

  const [profile, daily, blob] = await Promise.all([
    cloudRequest<GuaqCloudPull['profile'][]>(
      '/v1/rdb/rest/guaq_profiles?select=nickname,created_at,last_active_at&limit=1',
      { auth: 'user' },
    ),
    cloudRequest<GuaqCloudPull['daily']>(
      `/v1/rdb/rest/guaq_daily?select=day,seconds,plays,songs,hours&order=day.desc&limit=${Math.max(
        1,
        Math.min(1000, dayLimit),
      )}`,
      { auth: 'user' },
    ),
    cloudRequest<NonNullable<GuaqCloudPull['blob']>[]>(
      '/v1/rdb/rest/guaq_blobs?select=favorites,playlists,prefs,updated_at&limit=1',
      { auth: 'user' },
    ),
  ])

  // 任意一项失败都要把错误抛回去：静默返回空数据会让客户端误以为
  // 「云端没有记录」，进而把本地数据推上去覆盖掉
  const failed = [profile, daily, blob].find((r) => !r.ok)
  if (failed) {
    return { ok: false, status: failed.status, code: failed.code, error: failed.error }
  }

  return {
    ok: true,
    status: 200,
    data: {
      profile: Array.isArray(profile.data) && profile.data.length ? profile.data[0] : null,
      daily: Array.isArray(daily.data) ? daily.data : [],
      blob: Array.isArray(blob.data) && blob.data.length ? blob.data[0] : null,
    },
  }
}

async function purgeAccountData(): Promise<GuaqCloudResult<{ tables: string[] }>> {
  const uid = currentUid()
  if (!uid) return { ok: false, status: 401, code: 'NO_SESSION', error: '请先登录' }

  const done: string[] = []
  for (const table of ['guaq_daily', 'guaq_blobs', 'guaq_profiles']) {
    const res = await cloudRequest(`/v1/rdb/rest/${table}?user_id=eq.${encodeURIComponent(uid)}`, {
      method: 'DELETE',
      auth: 'user',
    })
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        code: res.code,
        error: `删除 ${table} 失败（已清理：${done.join('、') || '无'}）：${res.error ?? ''}`,
      }
    }
    done.push(table)
  }
  return { ok: true, status: 200, data: { tables: done } }
}

/**
 * 浏览器端云桥。形状由 CloudBridge 类型强制校验 —— 与桌面 preload 的方法签名
 * 有任何漂移都会在 `npm run check` 时报错。
 */
export const webCloudBridge: CloudBridge = {
  session: async () => sessionInfo(),
  sendCode,
  verifyCode,
  getCaptcha,
  verifyCaptcha,
  resetPassword,
  signUp,
  signIn,
  signOut: async () => {
    // silent：渲染层会切回未登录数据仓并整页重载
    clearSession({ silent: true })
    return { ok: true }
  },
  pushDaily,
  pushBlob,
  pushProfile,
  pull: pullAll,
  backfill: backfillDaily,
  purge: purgeAccountData,
  onSignedOut: (cb) => {
    signedOutListeners.add(cb)
  },
}
