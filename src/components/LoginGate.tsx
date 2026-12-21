import { useEffect, useRef, useState } from 'react'
import { ArrowRight, Loader2, LogIn, Mail, UserPlus } from 'lucide-react'
import type { useAccount } from '../hooks/useAccount'
import Segmented from './ui/Segmented'
import Card from './ui/Card'
import Button from './ui/Button'

interface LoginGateProps {
  account: ReturnType<typeof useAccount>
  /** 云端不可达时的兜底出口：只放行本次运行，不写任何持久标记 */
  onOffline: () => void
}

type Mode = 'signin' | 'signup' | 'forgot'

/**
 * 正在等待图形验证码的动作：验证通过后把原动作重放一次。
 * 登录：进入登录页即展示验证码，每次提交都先过验证码（比平台 5 次阈值更严），
 * 平台直接回 captcha_required 时同样弹图重来；
 * 注册/找回密码：第一步发码前始终先过验证码；后续步骤只在平台要求时弹。
 */
type CaptchaFor =
  'signin' | 'sendCode' | 'verifyCode' | 'signUp' | 'resetSend' | 'resetVerify' | 'resetSubmit'

/** 与主进程 cloudAuth 的 USERNAME_RE 保持一致（前端先拦，省一次往返） */
const USERNAME_RE = /^[a-z][0-9a-z_-]{5,24}$/

/** 注册与重置密码共用的密码规则（与平台报错口径一致） */
function passwordProblem(p: string): string | null {
  if (p.length < 8 || p.length > 32 || !/[a-zA-Z]/.test(p) || !/\d/.test(p)) {
    return '密码需 8-32 位，且同时包含字母和数字'
  }
  return null
}

/** 这些错误码表示「图形验证码这一环没通过」：token 无效/过期/已用，换图重来 */
const CAPTCHA_RETRY_CODES = new Set([
  'CAPTCHA_INVALID',
  'INVALID_CAPTCHA',
  'CAPTCHA_EXPIRED',
  'CAPTCHA_USED',
])

function isNetCode(code?: string): boolean {
  return code === 'NETWORK' || code === 'TIMEOUT' || code === 'HTTP_0'
}

/** 平台错误码大小写不统一（实测既有 INVALID_ARGUMENT，也有 captcha_required），统一按大写判 */
function upperCode(code?: string): string {
  return (code ?? '').toUpperCase()
}

/**
 * 平台要求人机验证。code 之外再看中文文案兜底：有的网关版本把 code 归成
 * INVALID_ARGUMENT，只在 error_description 里写 captcha required。
 */
function isCaptchaRequired(res: { code?: string; error?: string }): boolean {
  return upperCode(res.code) === 'CAPTCHA_REQUIRED' || res.error === '需要先完成图形验证码'
}

function isCaptchaRetry(res: { code?: string; error?: string }): boolean {
  return CAPTCHA_RETRY_CODES.has(upperCode(res.code)) || isCaptchaRequired(res)
}

/**
 * 启动门禁：未登录时不渲染主界面。
 *
 * 为什么放在 main 里而不是覆盖整个窗口：标题栏里有最小化/关闭按钮，
 * 门禁若盖住整窗，用户就只能去任务管理器关掉程序。
 *
 * 关于「离线使用」：只有在真的发生网络错误（不是密码错、不是验证码错）时
 * 才会出现这个出口。不写 localStorage、不持久化，重启后仍然要求登录 ——
 * 它解决的是「断网时别把人锁在门外」，不是给登录开后门。
 *
 * 关于图形验证码：图片与 token 只存在组件内存里，不落盘、不进会话；
 * 平台在「失败次数过多 / 发码受限」时会回 captcha_required，这里负责
 * 取图 → 校验换 captcha_token → 带 x-captcha-token 自动重放一次。
 */
export default function LoginGate({ account, onOffline }: LoginGateProps) {
  const [mode, setMode] = useState<Mode>('signin')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [netBlocked, setNetBlocked] = useState(false)

  // 登录
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')

  // 注册 / 找回密码 共用的三步字段（切模式时清空）
  const [step, setStep] = useState<1 | 2 | 3>(1)
  const [email, setEmail] = useState('')
  const [verificationId, setVerificationId] = useState('')
  const [code, setCode] = useState('')
  const [verificationToken, setVerificationToken] = useState('')
  // 注册第三步
  const [regUser, setRegUser] = useState('')
  const [regPass, setRegPass] = useState('')
  // 找回密码第三步
  const [resetPass, setResetPass] = useState('')
  const [resetPass2, setResetPass2] = useState('')

  // 图形验证码（只活在这个组件里）
  const [captchaFor, setCaptchaFor] = useState<CaptchaFor | null>(null)
  const [captchaImg, setCaptchaImg] = useState('')
  const [captchaToken, setCaptchaToken] = useState('')
  const [captchaInput, setCaptchaInput] = useState('')
  const [captchaWrong, setCaptchaWrong] = useState('')
  const [captchaLoading, setCaptchaLoading] = useState(false)
  /** 取图序号：连点刷新时作废迟到的旧响应，避免旧图覆盖新图 */
  const captchaReq = useRef(0)
  /** 同步准入闩：busy 状态要等下一次渲染才生效，挡不住同一帧内的连点 */
  const busyRef = useRef(false)

  const reset = () => {
    setError('')
    setNotice('')
  }

  /** 网络类错误才允许走离线出口；账号类错误必须让用户改输入 */
  const noteFailure = (res: { error?: string; code?: string }) => {
    if (isNetCode(res.code)) setNetBlocked(true)
    setError(res.error ?? '操作失败，请稍后重试')
  }

  /** 同步准入的异步包装：一次只跑一个动作，结束后无论成败都恢复可操作 */
  const runAction = async (fn: () => Promise<void>) => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    try {
      await fn()
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }

  /** 取/换一张图形验证码 */
  const refreshCaptcha = async () => {
    const seq = ++captchaReq.current
    setCaptchaLoading(true)
    setCaptchaWrong('')
    try {
      const res = await account.getCaptcha()
      if (seq !== captchaReq.current) return
      if (!res.ok || !res.image || !res.token) {
        setCaptchaImg('')
        setCaptchaToken('')
        if (isNetCode(res.code)) setNetBlocked(true)
        setCaptchaWrong(res.error ?? '图形验证码加载失败，请点击重试')
        return
      }
      setCaptchaImg(res.image)
      setCaptchaToken(res.token)
      setCaptchaInput('')
    } finally {
      if (seq === captchaReq.current) setCaptchaLoading(false)
    }
  }

  /** 打开验证码面板并拉一张新图 */
  const openCaptcha = async (forWhat: CaptchaFor) => {
    setCaptchaFor(forWhat)
    setCaptchaImg('')
    setCaptchaToken('')
    setCaptchaInput('')
    setCaptchaWrong('')
    await refreshCaptcha()
  }

  // 登录与注册都从一开始就展示图形验证码：每次提交都要先过验证码，
  // 不给脚本化批量尝试留「先试几次再说」的窗口
  useEffect(() => {
    const timer = setTimeout(() => void openCaptcha('signin'), 0)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  /** 关闭并清空验证码状态（同时作废在途取图） */
  const closeCaptcha = () => {
    captchaReq.current++
    setCaptchaFor(null)
    setCaptchaImg('')
    setCaptchaToken('')
    setCaptchaInput('')
    setCaptchaWrong('')
    setCaptchaLoading(false)
  }

  /** 校验用户输入的图形验证码；成功返回 captcha_token，失败在面板内提示 */
  const solveCaptcha = async (): Promise<string | null> => {
    const key = captchaInput.trim()
    if (!key) {
      setCaptchaWrong('请输入图中的字符')
      return null
    }
    if (!captchaToken) {
      await refreshCaptcha()
      return null
    }
    const res = await account.verifyCaptcha(captchaToken, key)
    if (!res.ok || !res.captchaToken) {
      if (isNetCode(res.code)) {
        noteFailure(res)
        setCaptchaWrong(res.error ?? '网络不可用，请检查网络')
        return null
      }
      const c = upperCode(res.code)
      if (
        c === 'CAPTCHA_EXPIRED' ||
        c === 'CAPTCHA_USED' ||
        res.error?.includes('过期') ||
        res.error?.includes('已使用')
      ) {
        await refreshCaptcha()
        setCaptchaWrong(res.error ?? '图形验证码已失效，请重新输入')
      } else {
        setCaptchaWrong(res.error ?? '图形验证码不正确，请重新输入')
        setCaptchaInput('')
      }
      return null
    }
    return res.captchaToken
  }

  const submitSignIn = async (captchaTokenForRequest?: string) => {
    const res = await account.signIn(username, password, captchaTokenForRequest)
    if (res.ok) {
      closeCaptcha()
      return
    }
    if (isCaptchaRequired(res)) {
      // 平台要求人机验证：清掉红字提示，直接弹验证码面板
      setError('')
      await openCaptcha('signin')
      if (captchaTokenForRequest) setCaptchaWrong('平台仍要求完成验证，请重新输入')
      return
    }
    if (captchaFor === 'signin' && isCaptchaRetry(res)) {
      // 带着 captcha_token 重放仍被判无效：视为令牌过期，换图重来
      await refreshCaptcha()
      setCaptchaWrong(res.error ?? '验证已失效，请重新输入图形验证码')
      return
    }
    if (captchaFor === 'signin') {
      // 密码错等失败：令牌已被这次请求消耗，换一张图并保留验证码面板，重试仍需先过验证码
      await refreshCaptcha()
      noteFailure(res)
      return
    }
    closeCaptcha()
    noteFailure(res)
  }

  const doSignIn = async () => {
    reset()
    if (!username.trim() || !password) {
      setError('请填写用户名和密码')
      return
    }
    await runAction(async () => {
      // 登录同样每次都先过图形验证码（客户端主动加严，不依赖平台 5 次阈值）
      if (captchaFor !== 'signin') {
        await openCaptcha('signin')
        return
      }
      const token = await solveCaptcha()
      if (!token) return
      await submitSignIn(token)
    })
  }

  const doSendCode = async () => {
    reset()
    if (!email.includes('@')) {
      setError('请填写正确的邮箱')
      return
    }
    await runAction(async () => {
      // 注册第一步始终先过图形验证码（客户端主动加严；平台只在发码高频时才要求）
      if (captchaFor !== 'sendCode') {
        await openCaptcha('sendCode')
        return
      }
      const token = await solveCaptcha()
      if (!token) return
      const res = await account.sendCode(email, token)
      if (!res.ok) {
        if (isCaptchaRequired(res)) {
          setError('')
          await openCaptcha('sendCode')
          setCaptchaWrong('平台仍要求完成验证，请重新输入')
          return
        }
        if (isCaptchaRetry(res)) {
          await refreshCaptcha()
          setCaptchaWrong(res.error ?? '验证已失效，请重新输入图形验证码')
          return
        }
        // 令牌多半已被这次请求消耗（如撞了 60 秒限频），换一张图准备重试
        if (!isNetCode(res.code)) await refreshCaptcha()
        noteFailure(res)
        return
      }
      if (res.isUser) {
        closeCaptcha()
        setMode('signin')
        setError('这个邮箱已经注册过了，请直接登录')
        return
      }
      setVerificationId(res.verificationId ?? '')
      setStep(2)
      closeCaptcha()
      setNotice(`验证码已发送到 ${email}，10 分钟内有效`)
    })
  }

  const doVerify = async () => {
    reset()
    if (code.trim().length !== 6) {
      setError('请输入 6 位验证码')
      return
    }
    await runAction(async () => {
      let token: string | undefined
      if (captchaFor === 'verifyCode') {
        const solved = await solveCaptcha()
        if (!solved) return
        token = solved
      }
      const res = await account.verifyCode(verificationId, code, token)
      if (!res.ok || !res.verificationToken) {
        if (isCaptchaRequired(res)) {
          setError('')
          await openCaptcha('verifyCode')
          setCaptchaWrong('平台仍要求完成验证，请重新输入')
          return
        }
        if (captchaFor === 'verifyCode' && isCaptchaRetry(res)) {
          await refreshCaptcha()
          setCaptchaWrong(res.error ?? '验证已失效，请重新输入图形验证码')
          return
        }
        // 用过 captcha_token 的请求失败（如邮箱验证码输错）：令牌已消耗，换图准备重试
        if (captchaFor === 'verifyCode' && !isNetCode(res.code)) await refreshCaptcha()
        noteFailure(res)
        return
      }
      setVerificationToken(res.verificationToken)
      closeCaptcha()
      setStep(3)
      setNotice('邮箱已验证，最后设置用户名和密码')
    })
  }

  const doSignUp = async () => {
    reset()
    if (!USERNAME_RE.test(regUser.trim())) {
      setError('用户名需小写字母开头、共 6-25 位，只能含 a-z 0-9 _ -')
      return
    }
    const pwErr = passwordProblem(regPass)
    if (pwErr) {
      setError(pwErr)
      return
    }
    await runAction(async () => {
      let token: string | undefined
      if (captchaFor === 'signUp') {
        const solved = await solveCaptcha()
        if (!solved) return
        token = solved
      }
      const res = await account.signUp({
        email,
        verificationToken,
        username: regUser.trim(),
        password: regPass,
        captchaToken: token,
      })
      if (!res.ok) {
        if (isCaptchaRequired(res)) {
          setError('')
          await openCaptcha('signUp')
          setCaptchaWrong('平台仍要求完成验证，请重新输入')
          return
        }
        if (captchaFor === 'signUp' && isCaptchaRetry(res)) {
          await refreshCaptcha()
          setCaptchaWrong(res.error ?? '验证已失效，请重新输入图形验证码')
          return
        }
        if (captchaFor === 'signUp' && !isNetCode(res.code)) await refreshCaptcha()
        noteFailure(res)
        return
      }
      // 成功后 enterScope 会整页重载；这里无需再做状态收尾
    })
  }

  /** 找回密码 · 第一步：给已注册邮箱发验证码（target=USER，未注册邮箱平台直接拒绝） */
  const doResetSend = async () => {
    reset()
    if (!email.includes('@')) {
      setError('请填写正确的邮箱')
      return
    }
    await runAction(async () => {
      if (captchaFor !== 'resetSend') {
        await openCaptcha('resetSend')
        return
      }
      const token = await solveCaptcha()
      if (!token) return
      const res = await account.sendCode(email, token, 'USER')
      if (!res.ok) {
        if (isCaptchaRequired(res)) {
          setError('')
          await openCaptcha('resetSend')
          setCaptchaWrong('平台仍要求完成验证，请重新输入')
          return
        }
        if (isCaptchaRetry(res)) {
          await refreshCaptcha()
          setCaptchaWrong(res.error ?? '验证已失效，请重新输入图形验证码')
          return
        }
        if (!isNetCode(res.code)) await refreshCaptcha()
        // 实测 target=USER 对未注册邮箱回 400 FAILED_PRECONDITION「账号不存在」
        if (
          (res.code ?? '').toLowerCase() === 'user_not_found' ||
          res.error?.includes('账号不存在')
        ) {
          setError('这个邮箱还没有注册，请检查邮箱或先注册')
          return
        }
        noteFailure(res)
        return
      }
      if (res.isUser === false) {
        await refreshCaptcha()
        setError('这个邮箱还没有注册，请检查邮箱或先注册')
        return
      }
      setVerificationId(res.verificationId ?? '')
      setCode('')
      setStep(2)
      closeCaptcha()
      setNotice(`验证码已发送到 ${email}，10 分钟内有效`)
    })
  }

  /** 找回密码 · 第二步：校验邮箱验证码换 verification_token */
  const doResetVerify = async () => {
    reset()
    if (code.trim().length !== 6) {
      setError('请输入 6 位验证码')
      return
    }
    await runAction(async () => {
      let token: string | undefined
      if (captchaFor === 'resetVerify') {
        const solved = await solveCaptcha()
        if (!solved) return
        token = solved
      }
      const res = await account.verifyCode(verificationId, code, token)
      if (!res.ok || !res.verificationToken) {
        if (isCaptchaRequired(res)) {
          setError('')
          await openCaptcha('resetVerify')
          setCaptchaWrong('平台仍要求完成验证，请重新输入')
          return
        }
        if (captchaFor === 'resetVerify' && isCaptchaRetry(res)) {
          await refreshCaptcha()
          setCaptchaWrong(res.error ?? '验证已失效，请重新输入图形验证码')
          return
        }
        if (captchaFor === 'resetVerify' && !isNetCode(res.code)) await refreshCaptcha()
        noteFailure(res)
        return
      }
      setVerificationToken(res.verificationToken)
      closeCaptcha()
      setStep(3)
      setNotice('邮箱已验证，请设置新密码')
    })
  }

  /** 找回密码 · 第三步：设新密码（成功后回登录页用新密码登录） */
  const doResetSubmit = async () => {
    reset()
    const pwErr = passwordProblem(resetPass)
    if (pwErr) {
      setError(pwErr)
      return
    }
    if (resetPass !== resetPass2) {
      setError('两次输入的新密码不一致')
      return
    }
    await runAction(async () => {
      let token: string | undefined
      if (captchaFor === 'resetSubmit') {
        const solved = await solveCaptcha()
        if (!solved) return
        token = solved
      }
      const res = await account.resetPassword({
        email,
        newPassword: resetPass,
        verificationToken,
        captchaToken: token,
      })
      if (!res.ok) {
        if (isCaptchaRequired(res)) {
          setError('')
          await openCaptcha('resetSubmit')
          setCaptchaWrong('平台仍要求完成验证，请重新输入')
          return
        }
        if (captchaFor === 'resetSubmit' && isCaptchaRetry(res)) {
          await refreshCaptcha()
          setCaptchaWrong(res.error ?? '验证已失效，请重新输入图形验证码')
          return
        }
        if (captchaFor === 'resetSubmit' && !isNetCode(res.code)) await refreshCaptcha()
        noteFailure(res)
        return
      }
      // 重置成功：清掉验证流程，回登录页（密码留空，提示用新密码登录）
      setMode('signin')
      setStep(1)
      setVerificationId('')
      setCode('')
      setVerificationToken('')
      setResetPass('')
      setResetPass2('')
      setPassword('')
      await openCaptcha('signin')
      reset()
      setNotice('密码已重置，请用新密码登录')
    })
  }

  const switchMode = (next: Mode) => {
    if (next === mode) return
    setMode(next)
    reset()
    setStep(1)
    if (next !== 'signin') {
      // 注册与找回共用 email/code 等字段，切过去时先清掉上一次的残留
      setEmail('')
      setCode('')
      setVerificationId('')
      setVerificationToken('')
    }
    if (next === 'signup') {
      // 注册第一步始终先过图形验证码
      void openCaptcha('sendCode')
    } else if (next === 'forgot') {
      void openCaptcha('resetSend')
    } else {
      void openCaptcha('signin')
    }
  }

  const captchaPanel = captchaFor !== null && (
    <div className="gate-captcha">
      <p className="gate-captcha-hint">为确认是真人操作，请输入下图中的字符</p>
      <div className="gate-captcha-row">
        {captchaImg ? (
          <img
            className="gate-captcha-img"
            src={captchaImg}
            alt="图形验证码，点击刷新"
            title="点击刷新"
            onClick={() => {
              if (!busy && !captchaLoading) void refreshCaptcha()
            }}
          />
        ) : (
          <button
            type="button"
            className="gate-captcha-placeholder"
            disabled={busy}
            onClick={() => void refreshCaptcha()}
          >
            {captchaLoading ? '加载中…' : '点击获取图形验证码'}
          </button>
        )}
        <button
          type="button"
          className="gate-link gate-captcha-refresh"
          disabled={busy || captchaLoading}
          onClick={() => void refreshCaptcha()}
        >
          换一张
        </button>
      </div>
      <label className="gate-field">
        <span>图形验证码</span>
        <input
          value={captchaInput}
          autoFocus={
            captchaFor === 'verifyCode' ||
            captchaFor === 'signUp' ||
            captchaFor === 'resetVerify' ||
            captchaFor === 'resetSubmit'
          }
          inputMode="text"
          autoComplete="off"
          maxLength={6}
          placeholder="输入图中字符，不区分大小写"
          onChange={(e) => setCaptchaInput(e.target.value)}
        />
      </label>
      {captchaWrong && <p className="gate-error">{captchaWrong}</p>}
    </div>
  )

  return (
    <div className="gate">
      <div className="gate-inner">
        <div className="gate-brand">
          <span className="brand-mark" aria-hidden="true" />
          <h1 className="gate-title">GUAQ</h1>
        </div>

        <Card className="gate-card glass-float">
          {mode !== 'forgot' && (
            <Segmented<Exclude<Mode, 'forgot'>>
              className="ui-segmented--gate"
              ariaLabel="登录或注册"
              value={mode}
              onChange={switchMode}
              options={[
                { value: 'signin', label: '登录', icon: <LogIn size={14} strokeWidth={2} /> },
                { value: 'signup', label: '注册', icon: <UserPlus size={14} strokeWidth={2} /> },
              ]}
            />
          )}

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

              {captchaFor === 'signin' && captchaPanel}

              {error && <p className="gate-error">{error}</p>}
              {notice && <p className="gate-notice">{notice}</p>}

              <Button
                type="submit"
                variant="primary"
                className="gate-submit"
                disabled={busy}
                icon={busy ? <Loader2 size={15} className="gate-spin" /> : <ArrowRight size={15} />}
              >
                {busy ? '登录中…' : captchaFor === 'signin' ? '验证并登录' : '登录'}
              </Button>

              <button type="button" className="gate-link" onClick={() => switchMode('forgot')}>
                忘记密码？
              </button>

              {netBlocked && (
                <button type="button" className="gate-offline" onClick={onOffline}>
                  网络不可用，先离线使用
                </button>
              )}
            </form>
          ) : mode === 'signup' ? (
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
                  {captchaFor === 'sendCode' && captchaPanel}
                  {error && <p className="gate-error">{error}</p>}
                  <Button
                    variant="primary"
                    className="gate-submit"
                    disabled={busy}
                    onClick={() => void doSendCode()}
                    icon={busy ? <Loader2 size={15} className="gate-spin" /> : <Mail size={15} />}
                  >
                    {busy ? '发送中…' : '发送验证码'}
                  </Button>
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
                  {captchaFor === 'verifyCode' && captchaPanel}
                  {error && <p className="gate-error">{error}</p>}
                  <Button
                    variant="primary"
                    className="gate-submit"
                    disabled={busy}
                    onClick={() => void doVerify()}
                    icon={
                      busy ? <Loader2 size={15} className="gate-spin" /> : <ArrowRight size={15} />
                    }
                  >
                    {busy ? '校验中…' : '验证并继续'}
                  </Button>
                  <button
                    type="button"
                    className="gate-link"
                    disabled={busy}
                    onClick={() => {
                      setStep(1)
                      reset()
                      void openCaptcha('sendCode')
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
                  {captchaFor === 'signUp' && captchaPanel}
                  {error && <p className="gate-error">{error}</p>}
                  <Button
                    variant="primary"
                    className="gate-submit"
                    disabled={busy}
                    onClick={() => void doSignUp()}
                    icon={
                      busy ? <Loader2 size={15} className="gate-spin" /> : <ArrowRight size={15} />
                    }
                  >
                    {busy ? '创建中…' : '完成注册'}
                  </Button>
                </>
              )}

              {notice && <p className="gate-notice">{notice}</p>}
            </div>
          ) : (
            <div className="gate-form">
              <div className="gate-steps" aria-label={`第 ${step} 步，共 3 步`}>
                <i className={step >= 1 ? 'on' : ''} />
                <i className={step >= 2 ? 'on' : ''} />
                <i className={step >= 3 ? 'on' : ''} />
              </div>

              {step === 1 && (
                <>
                  <p className="gate-hint">输入注册邮箱，验证后设置新密码</p>
                  <label className="gate-field">
                    <span>邮箱</span>
                    <input
                      type="email"
                      value={email}
                      autoFocus
                      autoComplete="email"
                      placeholder="注册时用的邮箱"
                      onChange={(e) => setEmail(e.target.value)}
                    />
                  </label>
                  {captchaFor === 'resetSend' && captchaPanel}
                  {error && <p className="gate-error">{error}</p>}
                  <Button
                    variant="primary"
                    className="gate-submit"
                    disabled={busy}
                    onClick={() => void doResetSend()}
                    icon={busy ? <Loader2 size={15} className="gate-spin" /> : <Mail size={15} />}
                  >
                    {busy ? '发送中…' : '发送验证码'}
                  </Button>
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
                  {captchaFor === 'resetVerify' && captchaPanel}
                  {error && <p className="gate-error">{error}</p>}
                  <Button
                    variant="primary"
                    className="gate-submit"
                    disabled={busy}
                    onClick={() => void doResetVerify()}
                    icon={
                      busy ? <Loader2 size={15} className="gate-spin" /> : <ArrowRight size={15} />
                    }
                  >
                    {busy ? '校验中…' : '验证并继续'}
                  </Button>
                  <button
                    type="button"
                    className="gate-link"
                    disabled={busy}
                    onClick={() => {
                      setStep(1)
                      reset()
                      void openCaptcha('resetSend')
                    }}
                  >
                    换个邮箱
                  </button>
                </>
              )}

              {step === 3 && (
                <>
                  <label className="gate-field">
                    <span>新密码</span>
                    <input
                      type="password"
                      value={resetPass}
                      autoFocus
                      autoComplete="new-password"
                      placeholder="8-32 位，含字母和数字"
                      onChange={(e) => setResetPass(e.target.value)}
                    />
                  </label>
                  <label className="gate-field">
                    <span>确认新密码</span>
                    <input
                      type="password"
                      value={resetPass2}
                      autoComplete="new-password"
                      placeholder="再输入一次新密码"
                      onChange={(e) => setResetPass2(e.target.value)}
                    />
                  </label>
                  {captchaFor === 'resetSubmit' && captchaPanel}
                  {error && <p className="gate-error">{error}</p>}
                  <Button
                    variant="primary"
                    className="gate-submit"
                    disabled={busy}
                    onClick={() => void doResetSubmit()}
                    icon={
                      busy ? <Loader2 size={15} className="gate-spin" /> : <ArrowRight size={15} />
                    }
                  >
                    {busy ? '提交中…' : '重置密码'}
                  </Button>
                  <button
                    type="button"
                    className="gate-link"
                    disabled={busy}
                    onClick={() => {
                      setStep(1)
                      reset()
                      void openCaptcha('resetSend')
                    }}
                  >
                    重新获取验证码
                  </button>
                </>
              )}

              {notice && <p className="gate-notice">{notice}</p>}
              <button
                type="button"
                className="gate-link"
                disabled={busy}
                onClick={() => switchMode('signin')}
              >
                返回登录
              </button>
            </div>
          )}
        </Card>
      </div>
    </div>
  )
}
