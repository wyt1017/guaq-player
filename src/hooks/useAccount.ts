// 账号状态与操作。
//
// 设计取舍：这里**不**保存密码、也不做「记住我」。
// 登录态由主进程用 refresh_token 自动续期（有效期 2 小时，提前 5 分钟刷新），
// 所以用户一周不打开播放器也不需要重新输密码，没必要为了省一次输入而把
// 密码留在渲染层内存或 localStorage 里。
import { useCallback, useEffect, useRef, useState } from 'react'
import { cloudBridge } from '../lib/cloud'
import { claimLocalData, currentScope, hasAccountScope, setScope } from '../lib/accountScope'
import { flushActiveTrack } from '../lib/playStats'

/**
 * 切换账号作用域并整页重载。
 *
 * 为什么必须 reload：收藏、歌单、听歌统计、音量、各种偏好散落在十几个模块的
 * 模块级状态里，运行时逐个重灌一定会漏掉一处（表现为「切了账号还有上个账号的
 * 残留」）。reload 一次几十毫秒，只在登录/登出时发生，换来的是绝对干净的切换。
 *
 * 登录时顺带把「未登录期间」产生的本地数据认领到账号仓（复制，不删除）。
 */
function enterScope(uid: string | null): void {
  // 先结算当前活跃收听段（写入**当前**数据仓），再认领本地数据 ——
  // 顺序反了的话，刚结算的秒数会落在认领之后才写的本地桶里，错过这次认领。
  // 切仓会整页 reload，这一步也避免 reload 丢掉尚未落盘的那一段。
  flushActiveTrack()
  if (uid) claimLocalData(uid)
  setScope(uid)
  window.location.reload()
}

export interface AccountState {
  /** 是否具备云能力（桌面端与网页端都为 true，纯 SSR 为 false） */
  available: boolean
  /**
   * 是否强制登录。
   * 桌面端：启动门禁，未登录不挂载主界面。
   * 网页端：登录是可选能力（用户可在标题栏/统计页主动登录），未登录照常使用。
   */
  enforced: boolean
  /** 是否已经读过一次会话（避免界面先闪「未登录」再跳成已登录） */
  ready: boolean
  loggedIn: boolean
  uid?: string
  username?: string
  /** 毫秒时间戳 */
  expiresAt?: number
}

const INITIAL: AccountState = { available: false, enforced: false, ready: false, loggedIn: false }

export interface ActionResult {
  ok: boolean
  error?: string
  code?: string
}

export function useAccount() {
  const [state, setState] = useState<AccountState>(INITIAL)
  // 卸载后不再 setState：账号操作可能在窗口关闭后才返回
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  const reload = useCallback(async () => {
    const bridge = cloudBridge()
    // 注意：这里**不能**在 await 之前同步 setState。
    // Web 预览时 bridge 为空，如果写成「没有 bridge 就立刻 setState」，
    // 就成了 effect 体内的同步状态更新，会触发 react-hooks/set-state-in-effect
    // 并造成挂载期级联渲染。统一先 await 一次，让所有分支都在微任务之后落状态。
    let session: { loggedIn: boolean; uid?: string; username?: string; expiresAt?: number } | null =
      null
    let sessionFailed = false
    if (bridge) {
      try {
        session = await bridge.session()
      } catch (e) {
        // IPC 瞬时失败不能当成「已登出」：那样 wantUid 会变 null 并切回本地数据仓，
        // 用户看到的就是听歌统计/收藏突然「被清空」（数据其实还在 @uid 仓里）。
        // 保持当前作用域不变，只如实报告这次的登录态读取失败。
        sessionFailed = true
        console.warn('[dbg] 读取会话失败（保留当前数据仓，不切换作用域）:', e)
      }
    }
    if (!alive.current) return
    if (!bridge) {
      setState({ available: false, enforced: false, ready: true, loggedIn: false })
      return
    }
    if (sessionFailed) {
      setState({
        available: true,
        enforced: Boolean(window.guaq?.isDesktop),
        ready: true,
        loggedIn: false,
      })
      return
    }
    // 校正作用域：会话里的账号必须和本地数据仓一致。
    // 不一致通常意味着上次异常退出、云端会话已失效，或者刚升级到「按账号分仓」
    // 的版本（数据还在未登录仓）。校正前**必须先认领**，否则直接切仓会让
    // 用户以为自己的听歌历史被清空了 —— 数据还在旧仓，只是账号仓是空的。
    const wantUid = session?.loggedIn && session.uid ? session.uid : null
    const haveScope = hasAccountScope() ? currentScope() : null
    if (wantUid !== haveScope) {
      // 同 enterScope：先把当前仓的活跃收听段结算，再认领并切仓
      flushActiveTrack()
      if (wantUid) claimLocalData(wantUid)
      setScope(wantUid)
      window.location.reload()
      return
    }
    setState({
      available: true,
      // 只有桌面端把登录当门禁；网页端是可选能力，不能把未登录用户挡在主界面外
      enforced: Boolean(window.guaq?.isDesktop),
      ready: true,
      loggedIn: Boolean(session?.loggedIn && session.uid),
      uid: session?.uid,
      username: session?.username,
      expiresAt: session?.expiresAt,
    })
  }, [])

  useEffect(() => {
    // 首帧先渲染骨架（ready=false），会话读取推到下一个任务：
    //  1. 避免「effect 体内同步触发状态更新」造成的挂载期级联渲染
    //     （react-hooks/set-state-in-effect 拦的正是这个）；
    //  2. 挂载不被一次 IPC 往返阻塞，界面先出来再补登录态。
    const timer = setTimeout(() => void reload(), 0)
    return () => clearTimeout(timer)
  }, [reload])

  /**
   * 会话被主进程判定失效时（令牌过期且刷新失败、被踢下线），立刻回到未登录态。
   *
   * 这里直接 setScope(null) 再重载，而不是先 reload 让校正逻辑去发现 ——
   * 后者会先刷一次（发现不一致）再刷一次（校正完），白白多一轮白屏。
   */
  useEffect(() => {
    const bridge = cloudBridge()
    if (!bridge?.onSignedOut) return
    bridge.onSignedOut(() => {
      // 会话失效会整页 reload 回未登录仓：先结算当前活跃收听段，避免这一段的秒数丢失
      flushActiveTrack()
      setScope(null)
      window.location.reload()
    })
  }, [])

  const signIn = useCallback(
    async (username: string, password: string, captchaToken?: string): Promise<ActionResult> => {
      const bridge = cloudBridge()
      if (!bridge) return { ok: false, error: '当前环境不支持登录（请使用桌面客户端）' }
      const res = await bridge.signIn({ username: username.trim(), password, captchaToken })
      if (res.ok) {
        // 切到该账号的数据仓并重载；下面的 return 只是让类型完整，
        // 页面此刻已经在重载了
        enterScope(res.session?.uid ?? null)
      }
      return { ok: res.ok, error: res.error, code: res.code }
    },
    [],
  )

  /** 第一步：发邮箱验证码（60 秒一次）；captchaToken 来自 verifyCaptcha；target='USER' 用于找回密码 */
  const sendCode = useCallback(
    async (
      email: string,
      captchaToken?: string,
      target?: 'ANY' | 'USER',
    ): Promise<
      ActionResult & { verificationId?: string; isUser?: boolean; expiresIn?: number }
    > => {
      const bridge = cloudBridge()
      if (!bridge) return { ok: false, error: '当前环境不支持注册（请使用桌面客户端）' }
      const res = await bridge.sendCode(email.trim(), captchaToken, target)
      return {
        ok: res.ok,
        error: res.error,
        code: res.code,
        verificationId: res.verificationId,
        isUser: res.isUser,
        expiresIn: res.expiresIn,
      }
    },
    [],
  )

  /** 第二步：校验验证码，换一次性 token */
  const verifyCode = useCallback(
    async (
      verificationId: string,
      code: string,
      captchaToken?: string,
    ): Promise<ActionResult & { verificationToken?: string }> => {
      const bridge = cloudBridge()
      if (!bridge) return { ok: false, error: '当前环境不支持注册（请使用桌面客户端）' }
      const res = await bridge.verifyCode(verificationId, code.trim(), captchaToken)
      return {
        ok: res.ok,
        error: res.error,
        code: res.code,
        verificationToken: res.verificationToken,
      }
    },
    [],
  )

  /** 第三步：建号并直接登录 */
  const signUp = useCallback(
    async (args: {
      email: string
      verificationToken: string
      username: string
      password: string
      captchaToken?: string
    }): Promise<ActionResult> => {
      const bridge = cloudBridge()
      if (!bridge) return { ok: false, error: '当前环境不支持注册（请使用桌面客户端）' }
      const res = await bridge.signUp({
        email: args.email.trim(),
        verificationToken: args.verificationToken,
        username: args.username.trim(),
        password: args.password,
        captchaToken: args.captchaToken,
      })
      if (res.ok) enterScope(res.session?.uid ?? null)
      return { ok: res.ok, error: res.error, code: res.code }
    },
    [],
  )

  /** 取一张图形验证码（图片 data URI + 校验用 token） */
  const getCaptcha = useCallback(async (): Promise<
    ActionResult & { image?: string; token?: string; expiresIn?: number }
  > => {
    const bridge = cloudBridge()
    if (!bridge) return { ok: false, error: '当前环境不支持图形验证码' }
    const res = await bridge.getCaptcha()
    return {
      ok: res.ok,
      error: res.error,
      code: res.code,
      image: res.image,
      token: res.token,
      expiresIn: res.expiresIn,
    }
  }, [])

  /** 校验图形验证码 → captcha_token（供 x-captcha-token 使用，默认 300 秒） */
  const verifyCaptcha = useCallback(
    async (
      token: string,
      key: string,
    ): Promise<ActionResult & { captchaToken?: string; expiresIn?: number }> => {
      const bridge = cloudBridge()
      if (!bridge) return { ok: false, error: '当前环境不支持图形验证码' }
      const res = await bridge.verifyCaptcha(token, key)
      return {
        ok: res.ok,
        error: res.error,
        code: res.code,
        captchaToken: res.captchaToken,
        expiresIn: res.expiresIn,
      }
    },
    [],
  )

  /** 找回密码：邮箱验证码换来的 verificationToken + 新密码 */
  const resetPassword = useCallback(
    async (args: {
      email: string
      newPassword: string
      verificationToken: string
      captchaToken?: string
    }): Promise<ActionResult> => {
      const bridge = cloudBridge()
      if (!bridge) return { ok: false, error: '当前环境不支持重置密码（请使用桌面客户端）' }
      const res = await bridge.resetPassword({
        email: args.email.trim(),
        newPassword: args.newPassword,
        verificationToken: args.verificationToken,
        captchaToken: args.captchaToken,
      })
      return { ok: res.ok, error: res.error, code: res.code }
    },
    [],
  )

  const signOut = useCallback(async () => {
    const bridge = cloudBridge()
    if (!bridge) return
    await bridge.signOut()
    // 回到未登录数据仓：否则上一账号的收藏会留在界面上，
    // 下一个人登录时看到的就是别人的数据
    enterScope(null)
  }, [])

  return {
    state,
    reload,
    signIn,
    sendCode,
    verifyCode,
    getCaptcha,
    verifyCaptcha,
    resetPassword,
    signUp,
    signOut,
  }
}
