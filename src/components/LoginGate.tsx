import { useState } from 'react'
import { ArrowRight, Loader2, LogIn, Mail, UserPlus } from 'lucide-react'
import type { useAccount } from '../hooks/useAccount'

interface LoginGateProps {
  account: ReturnType<typeof useAccount>
  /** 云端不可达时的兜底出口：只放行本次运行，不写任何持久标记 */
  onOffline: () => void
}

type Mode = 'signin' | 'signup'

/** 与主进程 cloudAuth 的 USERNAME_RE 保持一致（前端先拦，省一次往返） */
const USERNAME_RE = /^[a-z][0-9a-z_-]{5,24}$/

/**
 * 启动门禁：未登录时不渲染主界面。
 *
 * 为什么放在 main 里而不是覆盖整个窗口：标题栏里有最小化/关闭按钮，
 * 门禁若盖住整窗，用户就只能去任务管理器关掉程序。
 *
 * 关于「离线使用」：只有在真的发生网络错误（不是密码错、不是验证码错）时
 * 才会出现这个出口。不写 localStorage、不持久化，重启后仍然要求登录 ——
 * 它解决的是「断网时别把人锁在门外」，不是给登录开后门。
 */
export default function LoginGate({ account, onOffline }: LoginGateProps) {
  const [mode, setMode] = useState<Mode>('signin')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [netBlocked, setNetBlocked] = useState(false)
  /** 「忘记密码」说明展开态：目前没有自助重置，只能把真实代价说清楚 */
  const [forgotOpen, setForgotOpen] = useState(false)

  // 登录
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')

  // 注册三步
  const [step, setStep] = useState<1 | 2 | 3>(1)
  const [email, setEmail] = useState('')
  const [verificationId, setVerificationId] = useState('')
  const [code, setCode] = useState('')
  const [verificationToken, setVerificationToken] = useState('')
  const [regUser, setRegUser] = useState('')
  const [regPass, setRegPass] = useState('')

  const reset = () => {
    setError('')
    setNotice('')
  }

  /** 网络类错误才允许走离线出口；账号类错误必须让用户改输入 */
  const noteFailure = (res: { error?: string; code?: string }) => {
    const net = res.code === 'NETWORK' || res.code === 'TIMEOUT' || res.code === 'HTTP_0'
    if (net) setNetBlocked(true)
    setError(res.error ?? '操作失败，请稍后重试')
  }

  const doSignIn = async () => {
    reset()
    if (!username.trim() || !password) {
      setError('请填写用户名和密码')
      return
    }
    setBusy(true)
    try {
      const res = await account.signIn(username, password)
      if (!res.ok) noteFailure(res)
    } finally {
      setBusy(false)
    }
  }

  const doSendCode = async () => {
    reset()
    if (!email.includes('@')) {
      setError('请填写正确的邮箱')
      return
    }
    setBusy(true)
    try {
      const res = await account.sendCode(email)
      if (!res.ok) {
        noteFailure(res)
        return
      }
      if (res.isUser) {
        setMode('signin')
        setError('这个邮箱已经注册过了，请直接登录')
        return
      }
      setVerificationId(res.verificationId ?? '')
      setStep(2)
      setNotice(`验证码已发送到 ${email}，10 分钟内有效`)
    } finally {
      setBusy(false)
    }
  }

  const doVerify = async () => {
    reset()
    if (code.trim().length !== 6) {
      setError('请输入 6 位验证码')
      return
    }
    setBusy(true)
    try {
      const res = await account.verifyCode(verificationId, code)
      if (!res.ok || !res.verificationToken) {
        noteFailure(res)
        return
      }
      setVerificationToken(res.verificationToken)
      setStep(3)
      setNotice('邮箱已验证，最后设置用户名和密码')
    } finally {
      setBusy(false)
    }
  }

  const doSignUp = async () => {
    reset()
    if (!USERNAME_RE.test(regUser.trim())) {
      setError('用户名需小写字母开头、共 6-25 位，只能含 a-z 0-9 _ -')
      return
    }
    if (
      regPass.length < 8 ||
      regPass.length > 32 ||
      !/[a-zA-Z]/.test(regPass) ||
      !/\d/.test(regPass)
    ) {
      setError('密码需 8-32 位，且同时包含字母和数字')
      return
    }
    setBusy(true)
    try {
      const res = await account.signUp({
        email,
        verificationToken,
        username: regUser.trim(),
        password: regPass,
      })
      if (!res.ok) noteFailure(res)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="gate">
      <div className="gate-inner">
        <div className="gate-brand">
          <span className="brand-mark" aria-hidden="true" />
          <h1 className="gate-title">GUAQ</h1>
          {/* 说清「为什么非登不可」：原来的「登录后同步听歌时长、收藏与歌单」只讲了
              收益，没讲代价，用户看到的第一反应是「我就想听歌，凭什么要我注册」。 */}
          <p className="gate-slogan">收藏、歌单和听歌记录都存在账号里，换台电脑登录就能接着听</p>
        </div>

        <div className="gate-card glass-float">
          <div className="gate-tabs" role="tablist" aria-label="登录或注册">
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'signin'}
              className={`gate-tab${mode === 'signin' ? ' on' : ''}`}
              onClick={() => {
                setMode('signin')
                setForgotOpen(false)
                reset()
              }}
            >
              <LogIn size={14} strokeWidth={2} />
              登录
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'signup'}
              className={`gate-tab${mode === 'signup' ? ' on' : ''}`}
              onClick={() => {
                setMode('signup')
                setStep(1)
                setForgotOpen(false)
                reset()
              }}
            >
              <UserPlus size={14} strokeWidth={2} />
              注册
            </button>
          </div>

          {mode === 'signin' ? (
            <form
              className="gate-form"
              onSubmit={(e) => {
                e.preventDefault()
                void doSignIn()
              }}
            >
              {/* 首次使用者最常卡住的地方：不知道「用户名」从哪来。给他一句明确的下一步。 */}
              <p className="gate-hint">第一次用？点上方「注册」，邮箱验证一次就有账号了</p>
              <label className="gate-field">
                <span>用户名</span>
                <input
                  value={username}
                  autoFocus
                  autoComplete="username"
                  placeholder="注册时设置的用户名"
                  onChange={(e) => setUsername(e.target.value)}
                />
              </label>
              <label className="gate-field">
                <span>密码</span>
                <input
                  type="password"
                  value={password}
                  autoComplete="current-password"
                  placeholder="8-32 位，含字母和数字"
                  onChange={(e) => setPassword(e.target.value)}
                />
              </label>

              {error && <p className="gate-error">{error}</p>}
              {notice && <p className="gate-notice">{notice}</p>}

              <button type="submit" className="gate-submit" disabled={busy}>
                {busy ? <Loader2 size={15} className="gate-spin" /> : <ArrowRight size={15} />}
                {busy ? '登录中…' : '登录'}
              </button>

              {/* 忘记密码：没有自助重置接口，但不能连入口都不给 —— 用户会以为是自己没找到，
                  然后在界面上反复翻；不如一次说清「没有」以及「代价是什么」。 */}
              <button
                type="button"
                className="gate-link"
                aria-expanded={forgotOpen}
                onClick={() => setForgotOpen((v) => !v)}
              >
                {forgotOpen ? '收起' : '忘记密码？'}
              </button>
              {forgotOpen && (
                <p className="gate-note">
                  目前没有自助重置密码的入口。如果确实想不起来，可以用另一个邮箱注册新账号继续使用；
                  但旧账号里的收藏、歌单与听歌记录不会自动带过来，请谨慎。
                </p>
              )}

              {netBlocked && (
                <button type="button" className="gate-offline" onClick={onOffline}>
                  网络不可用，先离线使用
                </button>
              )}
            </form>
          ) : (
            <div className="gate-form">
              <div className="gate-steps" aria-label={`第 ${step} 步，共 3 步`}>
                <i className={step >= 1 ? 'on' : ''} />
                <i className={step >= 2 ? 'on' : ''} />
                <i className={step >= 3 ? 'on' : ''} />
              </div>

              {step === 1 && (
                <>
                  <label className="gate-field">
                    <span>邮箱</span>
                    <input
                      type="email"
                      value={email}
                      autoFocus
                      autoComplete="email"
                      placeholder="用于接收验证码，注册后不再需要"
                      onChange={(e) => setEmail(e.target.value)}
                    />
                  </label>
                  {error && <p className="gate-error">{error}</p>}
                  <button
                    type="button"
                    className="gate-submit"
                    disabled={busy}
                    onClick={() => void doSendCode()}
                  >
                    {busy ? <Loader2 size={15} className="gate-spin" /> : <Mail size={15} />}
                    {busy ? '发送中…' : '发送验证码'}
                  </button>
                </>
              )}

              {step === 2 && (
                <>
                  <label className="gate-field">
                    <span>验证码</span>
                    <input
                      value={code}
                      autoFocus
                      inputMode="numeric"
                      maxLength={6}
                      placeholder="邮件里的 6 位数字"
                      onChange={(e) => setCode(e.target.value)}
                    />
                  </label>
                  {error && <p className="gate-error">{error}</p>}
                  <button
                    type="button"
                    className="gate-submit"
                    disabled={busy}
                    onClick={() => void doVerify()}
                  >
                    {busy ? <Loader2 size={15} className="gate-spin" /> : <ArrowRight size={15} />}
                    {busy ? '校验中…' : '验证并继续'}
                  </button>
                  <button
                    type="button"
                    className="gate-link"
                    disabled={busy}
                    onClick={() => {
                      setStep(1)
                      reset()
                    }}
                  >
                    换个邮箱
                  </button>
                </>
              )}

              {step === 3 && (
                <>
                  <label className="gate-field">
                    <span>用户名</span>
                    <input
                      value={regUser}
                      autoFocus
                      autoComplete="username"
                      placeholder="小写字母开头，共 6-25 位"
                      onChange={(e) => setRegUser(e.target.value)}
                    />
                  </label>
                  <label className="gate-field">
                    <span>密码</span>
                    <input
                      type="password"
                      value={regPass}
                      autoComplete="new-password"
                      placeholder="8-32 位，含字母和数字"
                      onChange={(e) => setRegPass(e.target.value)}
                    />
                  </label>
                  {error && <p className="gate-error">{error}</p>}
                  <button
                    type="button"
                    className="gate-submit"
                    disabled={busy}
                    onClick={() => void doSignUp()}
                  >
                    {busy ? <Loader2 size={15} className="gate-spin" /> : <ArrowRight size={15} />}
                    {busy ? '创建中…' : '完成注册'}
                  </button>
                </>
              )}

              {notice && <p className="gate-notice">{notice}</p>}
            </div>
          )}
        </div>

        <p className="gate-foot">账号数据保存在云端 · 本机的听歌记录始终保留</p>
      </div>
    </div>
  )
}
