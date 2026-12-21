// 账号：发码 → 验码 → 注册 → 登录 → 登出。
//
// 关于「为什么注册要过邮箱」：平台的 signup 接口不接受纯用户名密码
// （实测 501 UNIMPLEMENTED: "you can not signup just by username and password"），
// 只支持 email/phone + verification_token + username + password 的组合。
// 所以注册必须收一次验证码；**之后登录走用户名密码，不再发邮件**。
import {
  CLOUD_ENV,
  clearSession,
  cloudRequest,
  deviceId,
  getSession,
  setSession,
} from './cloudClient'

/** 会话摘要：渲染层只该看到这些，assess/refresh token 不出主进程 */
export interface SessionInfo {
  loggedIn: boolean
  uid?: string
  username?: string
  /** 注册时填的邮箱；老会话（升级前登录的）没有，故为可选 */
  email?: string
  /** 毫秒时间戳，界面可用它提示「登录状态即将过期」 */
  expiresAt?: number
}

function toInfo(): SessionInfo {
  const s = getSession()
  if (!s) return { loggedIn: false }
  return {
    loggedIn: true,
    uid: s.uid,
    username: s.username,
    email: s.email,
    expiresAt: s.expiresAt,
  }
}

export function sessionInfo(): SessionInfo {
  return toInfo()
}

interface TokenResponse {
  access_token?: string
  refresh_token?: string
  expires_in?: number
  sub?: string
}

/** 从认证接口的标准返回里落地会话；缺字段按失败处理，绝不存半个会话 */
function adoptToken(json: TokenResponse | undefined, username: string, email?: string) {
  if (!json?.access_token || !json.refresh_token || !json.sub) {
    clearSession()
    return { ok: false as const, error: '登录响应缺少令牌字段', code: 'BAD_TOKEN' }
  }
  const prev = getSession()
  setSession({
    accessToken: json.access_token,
    refreshToken: json.refresh_token,
    expiresAt: Date.now() + (json.expires_in ?? 7200) * 1000,
    uid: json.sub,
    username,
    // 邮箱只在注册那一步拿得到：登录（signin）传不进来，
    // 但不能因此把同一账号已记下的邮箱抹掉 —— 所以按 uid 相同来继承。
    email: email ?? (prev && prev.uid === json.sub ? prev.email : undefined),
  })
  return { ok: true as const, session: toInfo() }
}

/**
 * 认证接口统一的附加请求头：设备标识 + 可选的图形验证码令牌。
 * captchaToken 来自 verifyCaptcha()，只在当前这次被中断的动作里用一次，不落盘。
 */
function authHeaders(captchaToken?: string): Record<string, string> {
  const headers: Record<string, string> = { 'x-device-id': deviceId() }
  if (captchaToken) headers['x-captcha-token'] = captchaToken
  return headers
}

/**
 * 发邮箱验证码。同一邮箱 60 秒一次、同 IP 每小时 10 次（平台硬限制）。
 * target：'ANY' 注册/登录场景（邮箱是否已注册都给发）；'USER' 找回密码场景
 * （只给已注册邮箱发，未注册直接报 user_not_found，不泄露账号是否存在）。
 */
export async function sendCode(
  email: string,
  captchaToken?: string,
  target: 'ANY' | 'USER' = 'ANY',
) {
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
    /** true 表示该邮箱已注册过，应引导用户直接登录 */
    isUser: res.data.is_user === true,
  }
}

/** 校验验证码 → 换取一次性 verification_token（600 秒内有效） */
export async function verifyCode(verificationId: string, code: string, captchaToken?: string) {
  const res = await cloudRequest<{ verification_token?: string; expires_in?: number }>(
    '/auth/v1/verification/verify',
    {
      method: 'POST',
      body: { verification_id: verificationId, verification_code: code },
      headers: authHeaders(captchaToken),
    },
  )
  if (!res.ok || !res.data?.verification_token) {
    return { ok: false as const, error: res.error ?? '验证码校验失败', code: res.code }
  }
  return { ok: true as const, verificationToken: res.data.verification_token }
}

/**
 * 取一张图形验证码：图片是 data:image/gif;base64,…，token 默认 300 秒有效。
 * 平台在「登录失败次数过多 / 发码频率受限」时会回 captcha_required；
 * 注册第一步也由界面主动先过这一道。
 */
export async function getCaptcha() {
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

/** 校验用户输入的图形验证码 → 换一次性 captcha_token（默认 300 秒，供 x-captcha-token 使用） */
export async function verifyCaptcha(token: string, key: string) {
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

/** 用户名的真实规则来自平台报错，比文档严格：小写字母开头 + 5~24 位，总长 6~25 */
export const USERNAME_RE = /^[a-z][0-9a-z_-]{5,24}$/

/** 注册并直接登录（邮箱只在这一步用到） */
export async function signUp(args: {
  email: string
  verificationToken: string
  username: string
  password: string
  captchaToken?: string
}): Promise<{ ok: boolean; session?: SessionInfo; error?: string; code?: string }> {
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
  // 注册是唯一能拿到邮箱的时刻，务必在这里落进会话（后台靠它认人）
  const adopted = adoptToken(res.data, args.username, args.email.trim())
  return adopted.ok ? { ok: true, session: adopted.session } : { ok: false, error: adopted.error }
}

/** 用户名密码登录（日常入口，不发邮件） */
export async function signIn(args: {
  username: string
  password: string
  captchaToken?: string
}): Promise<{ ok: boolean; session?: SessionInfo; error?: string; code?: string }> {
  const res = await cloudRequest<TokenResponse>('/auth/v1/signin', {
    method: 'POST',
    body: { username: args.username, password: args.password, client_id: CLOUD_ENV },
    headers: authHeaders(args.captchaToken),
  })
  if (!res.ok) return { ok: false, error: res.error, code: res.code }
  const adopted = adoptToken(res.data, args.username)
  return adopted.ok ? { ok: true, session: adopted.session } : { ok: false, error: adopted.error }
}

/**
 * 找回密码：用邮箱验证码换来的 verification_token 直接设新密码（POST /auth/v1/reset）。
 * 不需要登录态；成功后旧密码立即失效，再回登录页用新密码登录。
 */
export async function resetPassword(args: {
  email: string
  newPassword: string
  verificationToken: string
  captchaToken?: string
}): Promise<{ ok: boolean; error?: string; code?: string }> {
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
    // 直译会变成「用户名或密码不正确」，在重置场景里误导用户，单独改写
    if (res.status === 404) {
      return { ok: false, error: '验证已失效，请重新获取邮箱验证码', code: res.code }
    }
    return { ok: false, error: res.error, code: res.code }
  }
  return { ok: true }
}

/** 登出：本地清会话即生效（令牌有效期短，无需服务端吊销） */
export function signOut(): { ok: true } {
  // silent：渲染层自己会切回未登录数据仓并整页重载，
  // 这里再广播一次「已登出」只会让页面多刷一遍
  clearSession({ silent: true })
  return { ok: true }
}
