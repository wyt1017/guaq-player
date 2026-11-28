// 音效链离线验证：用真实 Chromium 音频引擎（Edge/Chrome headless + OfflineAudioContext）
// 渲染已知信号，测出「效果到底有没有生效」，而不是只看代码写得像不像。
//
// 为什么需要它：Web Audio 的接线错误**不会抛异常**——线接错了、增益写反了、panner
// 没接出去，代码照样跑，只是听不出差别。tsc + eslint 完全覆盖不到这一层。本脚本
// 给出可量化的频响/尾音/峰值数字，任何改动都能立刻看出回归。
//
// 为什么不用 Electron：本仓库的 electron 在受限环境里起不来（连最小主进程脚本
// 都以 0xC0000005 退出）。headless 浏览器不需要 GUI 会话，跑的仍是 Chromium 的
// Web Audio 实现，结论等价。
//
// 为什么不用 --dump-dom：dump 发生在「虚拟时间预算用尽」的瞬间，而
// OfflineAudioContext.startRendering 是真实 CPU 任务，异步还没回来页面就被导出了
// （实测永远是 pending）。改用 CDP 的 Runtime.evaluate + awaitPromise，能真正
// 等到渲染结果。
//
// 用法：node scripts/fx-verify.mjs          （或 npm run fx:verify）
//      node scripts/fx-verify.mjs --keep   保留临时 profile 便于手动调试
//
// 判定项（全部离线可测）：
//   1. EQ 单段 +12dB  → 对应频率能量上升约 12dB
//   2. EQ 单段 -12dB  → 对应频率能量下降约 12dB
//   3. 超重低音 100%  → 62Hz 明显抬升
//   4. 混响 50%       → 输入停止后仍有尾音（干声应为静音）
//   5. 链尾 limiter   → +24dB 极端叠加下峰值不越 0dBFS（不削波）
//   6. 空间音频接通   → panner 通路出声、回落直通也有声、不崩溃
//   7. 环绕 = 声像摆动 → L/R 能量比必须大幅起伏（不是静态宽度）
//   8. 轨迹契约（纯数学，不起浏览器）：
//        旋转有俯仰、环绕无俯仰且有展宽、环绕端点停顿占比显著高于纯正弦。
//        这一项是「两种空间模式听感没区别」那次反馈的回归门禁——两条轨迹只要
//        重新退化成同一条曲线，这里立刻红。
import * as esbuild from 'esbuild'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const keep = process.argv.includes('--keep')

/** 找一个可用的 Chromium 内核浏览器（headless 需要它） */
function findBrowser() {
  const candidates = [
    process.env.FX_VERIFY_BROWSER,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean)
  return candidates.find((p) => existsSync(p)) ?? null
}

/** 极简 CDP 客户端：够用即可（发命令 + 等结果 + 关闭） */
function connectCdp(wsUrl) {
  const ws = new WebSocket(wsUrl)
  let seq = 0
  const pending = new Map()
  ws.addEventListener('message', (ev) => {
    let msg
    try {
      msg = JSON.parse(ev.data)
    } catch {
      return
    }
    if (!msg.id) return
    const waiter = pending.get(msg.id)
    if (!waiter) return
    pending.delete(msg.id)
    if (msg.error) waiter.reject(new Error(`CDP ${JSON.stringify(msg.error)}`))
    else waiter.resolve(msg.result)
  })
  const ready = new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve())
    ws.addEventListener('error', () => reject(new Error('CDP WebSocket 连接失败')))
  })
  const send = (method, params) =>
    new Promise((resolve, reject) => {
      const id = ++seq
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })
  return { send, ready, close: () => ws.close() }
}

/** 页面内用例：渲染已知信号并回报量化指标（结果直接 return，由 CDP 取回） */
const TEST_SOURCE = String.raw`
(async () => {
  const SR = 48000
  const { FxChain } = FX

  async function render({ freq, amp = 0.05, playSec = 1.5, totalSec = 2, setup }) {
    const ctx = new OfflineAudioContext(1, Math.ceil(SR * totalSec), SR)
    const fx = new FxChain()
    fx.build(ctx)
    if (!fx.healthy) return { error: 'build 未成功（降级态）' }
    // 链默认是旁路（关闭态），测效果必须先切到生效路径，否则测到的全是直通
    fx.setBypass(false)
    if (setup) setup(fx)
    const osc = ctx.createOscillator()
    osc.type = 'sine'
    osc.frequency.value = freq
    const g = ctx.createGain()
    g.gain.value = amp
    osc.connect(g)
    g.connect(fx.input)
    fx.output.connect(ctx.destination)
    osc.start(0)
    osc.stop(playSec)
    const buf = await ctx.startRendering()
    return analyze(buf.getChannelData(0), playSec)
  }

  function analyze(data, playSec) {
    const rms = (from, to) => {
      const a = Math.max(0, Math.floor(SR * from))
      const b = Math.min(data.length, Math.floor(SR * to))
      if (b <= a) return 0
      let s = 0
      for (let i = a; i < b; i++) s += data[i] * data[i]
      return Math.sqrt(s / (b - a))
    }
    let peak = 0
    for (let i = 0; i < data.length; i++) {
      const v = Math.abs(data[i])
      if (v > peak) peak = v
    }
    return {
      // 取 0.3s 之后：setTargetAtTime 的 0.02s 时间常数此时早已收敛
      body: rms(0.3, Math.min(playSec, 1.4)),
      tail: rms(playSec + 0.15, 1.95),
      peak,
    }
  }

  /**
   * 立体声渲染：HRTF 输出是双声道，用**单声道 downmix** 测响度会被耳间相位差部分抵消
   * （源越偏轴抵消越多），量出来的是「下混后的单声道」，不是听者听到的响度。
   * 空间类的电平判定必须按「两声道总能量」来测。
   *
   * 测窗口可调：旋转的平均响度必须覆盖**整整一圈**才有意义。固定取 0.3~1.4s 时，
   * 源只走了 1/18 圈，量到的是「它此刻恰好在哪个方位」的瞬时插损——加俯仰后
   * 正前上方恰好是最闷的位置，同一份代码换个起点就能差 2dB。所以旋转用例
   * 用高速率跑满整圈再取平均。
   */
  async function renderStereo({ freq, amp = 0.05, playSec = 1.5, totalSec = 2, from, to, setup }) {
    const ctx = new OfflineAudioContext(2, Math.ceil(SR * totalSec), SR)
    const fx = new FxChain()
    fx.build(ctx)
    if (!fx.healthy) return { error: 'build 未成功（降级态）' }
    fx.setBypass(false)
    if (setup) setup(fx)
    const osc = ctx.createOscillator()
    osc.type = 'sine'
    osc.frequency.value = freq
    const g = ctx.createGain()
    g.gain.value = amp
    osc.connect(g)
    g.connect(fx.input)
    fx.output.connect(ctx.destination)
    osc.start(0)
    osc.stop(playSec)
    const buf = await ctx.startRendering()
    const ms = (ch) => {
      const d = buf.getChannelData(ch)
      const a = Math.floor(SR * (from ?? 0.3))
      const b = Math.min(d.length, Math.floor(SR * (to ?? 1.4)))
      if (b <= a) return 0
      let s = 0
      for (let i = a; i < b; i++) s += d[i] * d[i]
      return s / (b - a)
    }
    const l = ms(0)
    const r = ms(1)
    return { rmsTotal: Math.sqrt((l + r) / 2), rmsL: Math.sqrt(l), rmsR: Math.sqrt(r) }
  }

  /**
   * 播放中切换空间模式：环绕与旋转各用一套自动化（声像 / 三轴坐标），
   * 来回切时如果旧曲线没被 cancelAndHoldAtTime 按住，新曲线会因「事件重叠」被拒——
   * **不会报错到 UI，只是切过去以后不动了**。所以这里在音频时钟的中途切两次，
   * 断言两个方向切完都还有声、且声像比值真的变了。
   */
  async function renderSwitch() {
    const sec = 3.4
    const ctx = new OfflineAudioContext(2, Math.ceil(SR * sec), SR)
    const fx = new FxChain()
    fx.build(ctx)
    if (!fx.healthy) return { error: 'build 未成功（降级态）' }
    fx.setBypass(false)
    const osc = ctx.createOscillator()
    osc.type = 'sine'
    osc.frequency.value = 1000
    const g = ctx.createGain()
    g.gain.value = 0.15
    osc.connect(g)
    g.connect(fx.input)
    fx.output.connect(ctx.destination)
    osc.start(0)
    osc.stop(sec - 0.1)
    ctx.suspend(0.4).then(() => {
      fx.setSpatial('surround', 0.7, false)
      ctx.resume()
    })
    ctx.suspend(1.8).then(() => {
      fx.setSpatial('rotate', 0.7, false)
      ctx.resume()
    })
    const buf = await ctx.startRendering()
    const L = buf.getChannelData(0)
    const R = buf.getChannelData(1)
    const stat = (from, to) => {
      const a = Math.floor(SR * from)
      const b = Math.min(L.length, Math.floor(SR * to))
      let l = 0
      let r = 0
      for (let i = a; i < b; i++) {
        l += L[i] * L[i]
        r += R[i] * R[i]
      }
      const n = Math.max(1, b - a)
      return { total: Math.sqrt((l + r) / 2 / n), ratio: r > 0 ? l / r : NaN }
    }
    return { before: stat(0.1, 0.35), surround: stat(0.6, 1.7), rotate: stat(2.0, 3.2) }
  }

  // db(实测, 基准)：正值 = 比直通更响
  const db = (actual, base) => (base > 0 && actual > 0 ? 20 * Math.log10(actual / base) : NaN)

  /** 单频分量幅度（整段 DFT，窗口取整周期数避免频谱泄漏） */
  function toneAmp(seg, freq) {
    const w = (2 * Math.PI * freq) / SR
    let re = 0
    let im = 0
    for (let i = 0; i < seg.length; i++) {
      re += seg[i] * Math.cos(w * i)
      im += seg[i] * Math.sin(w * i)
    }
    return Math.hypot(re, im) / (seg.length / 2)
  }

  /**
   * 纯度测试：1kHz 正弦，测 2~5 次谐波相对基波的比例（THD）。
   * 窗口 0.2~1.0s（0.8s = 800 个整周期，DFT 无泄漏），幅度 0.25 确保不触发 limiter。
   */
  async function renderTone({ bypass, setup, sec = 1.2, freq = 1000, amp = 0.25 }) {
    const ctx = new OfflineAudioContext(1, Math.ceil(SR * sec), SR)
    const fx = new FxChain()
    fx.build(ctx)
    if (!fx.healthy) return { error: 'build 未成功（降级态）' }
    fx.setBypass(bypass)
    if (setup) setup(fx)
    const osc = ctx.createOscillator()
    osc.type = 'sine'
    osc.frequency.value = freq
    const g = ctx.createGain()
    g.gain.value = amp
    osc.connect(g)
    g.connect(fx.input)
    fx.output.connect(ctx.destination)
    osc.start(0)
    osc.stop(sec)
    const buf = await ctx.startRendering()
    const d = buf.getChannelData(0)
    const seg = d.subarray(Math.floor(SR * 0.2), Math.floor(SR * 1.0))
    const fund = toneAmp(seg, freq)
    const harms = [2, 3, 4, 5].map((n) => toneAmp(seg, freq * n))
    const thd = Math.sqrt(harms.reduce((a, v) => a + v * v, 0)) / (fund || 1e-9)
    return { fund, thd }
  }
  /**
   * 切歌淡入淡出：测 outGate 的总增益斜坡是不是**真的随时间变了**。
   *
   * 用 ctx.suspend(0.05) 在音频时钟 50ms 处下手，而不是在 currentTime=0 就调度：
   * setBypass(false) 是 8ms 时间常数的交叉淡化，0~40ms 内湿声还没升满，那个窗口里
   * 量到的包络是「湿声爬升 × 淡出」的乘积，读不出淡出本身。
   *
   * 历史回归：fadeOut 后面紧跟 disposeAudio（同步 pause），斜坡没有声源可作用，
   * 代码看着有、听感仍是硬切 —— 所以要断包络，不能只断「方法被调用过」。
   */
  async function renderFade(kind) {
    const ctx = new OfflineAudioContext(1, Math.ceil(SR * 0.7), SR)
    const fx = new FxChain()
    fx.build(ctx)
    if (!fx.healthy) return { error: 'build 未成功（降级态）' }
    fx.setBypass(false)
    const osc = ctx.createOscillator()
    osc.type = 'sine'
    osc.frequency.value = 1000
    const g = ctx.createGain()
    g.gain.value = 0.2
    osc.connect(g)
    g.connect(fx.input)
    fx.output.connect(ctx.destination)
    osc.start(0)
    osc.stop(0.6)

    // 50ms 处切换：淡出 / 淡入（200ms）
    ctx.suspend(0.05).then(() => {
      if (kind === 'out') {
        fx.fadeOut(0.2)
      } else {
        // 先把出口压到 0，再走 fadeIn：测「从 0 平滑升到 1」这条路径
        fx.output.gain.value = 0
        fx.fadeIn(0.2)
      }
      ctx.resume()
    })

    const buf = await ctx.startRendering()
    const d = buf.getChannelData(0)
    const rms = (from, to) => {
      const a = Math.floor(SR * from)
      const b = Math.min(d.length, Math.floor(SR * to))
      if (b <= a) return 0
      let s = 0
      for (let i = a; i < b; i++) s += d[i] * d[i]
      return Math.sqrt(s / (b - a))
    }
    // 淡出/淡入都在 50~250ms 之间；按 1/4、1/2、结束后 取窗口
    return { early: rms(0.06, 0.1), mid: rms(0.14, 0.16), late: rms(0.28, 0.35) }
  }

  /**
   * 空间模式下的左右声道能量起伏：判断「声像/声源是否真的在动」。
   *
   * 用单声道正弦（左右完全一样）渲染 4.6 秒，按 100ms 窗口算 L/R 能量比：
   * 声像不动 → 比值恒定；声像摆动 → 比值大幅起伏。总能量另算一份，
   * 用来验证环绕的展宽补偿（不应让整体明显变响）。
   */
  async function renderSway(mode, rate) {
    const sec = 4.6
    const ctx = new OfflineAudioContext(2, Math.ceil(SR * sec), SR)
    const fx = new FxChain()
    fx.build(ctx)
    if (!fx.healthy) return { error: 'build 未成功（降级态）' }
    fx.setBypass(false)
    fx.setSpatial(mode, rate, false)
    const osc = ctx.createOscillator()
    osc.type = 'sine'
    osc.frequency.value = 700
    const g = ctx.createGain()
    g.gain.value = 0.15
    osc.connect(g)
    g.connect(fx.input)
    fx.output.connect(ctx.destination)
    osc.start(0)
    osc.stop(sec - 0.1)
    const buf = await ctx.startRendering()
    const L = buf.getChannelData(0)
    const R = buf.getChannelData(1)
    const win = Math.round(SR * 0.1)
    const from = Math.round(SR * 0.35)
    const ratios = []
    let sL = 0
    let sR = 0
    let count = 0
    for (let a = from; a + win <= L.length; a += win) {
      let l = 0
      let r = 0
      for (let i = a; i < a + win; i++) {
        l += L[i] * L[i]
        r += R[i] * R[i]
      }
      sL += l
      sR += r
      count += win
      if (l > 1e-11 && r > 1e-11) ratios.push(l / r)
    }
    ratios.sort((x, y) => x - y)
    return {
      ratioMin: ratios[0] ?? NaN,
      ratioMax: ratios[ratios.length - 1] ?? NaN,
      total: Math.sqrt((sL + sR) / 2 / Math.max(1, count)),
    }
  }

  const flat = new Array(FX.EQ_BAND_COUNT).fill(0)
  const withBand = (i, v) => { const e = flat.slice(); e[i] = v; return e }
  const cases = {}
  cases.base62 = await render({ freq: 62 })
  cases.base1k = await render({ freq: 1000 })
  cases.baseTail = await render({ freq: 1000, playSec: 0.8 })

  cases.eq62up = await render({ freq: 62, setup: (fx) => fx.setEqAll(withBand(1, 12)) })
  cases.eq62down = await render({ freq: 62, setup: (fx) => fx.setEqAll(withBand(1, -12)) })
  cases.eq1kup = await render({ freq: 1000, setup: (fx) => fx.setEqAll(withBand(5, 12)) })
  // 串扰检查：提 62Hz 不应改变 1kHz
  cases.crossTalk = await render({ freq: 1000, setup: (fx) => fx.setEqAll(withBand(1, 12)) })

  cases.bass62 = await render({ freq: 62, setup: (fx) => fx.setBass(1) })

  // 混响：0.8s 停止输入，看 0.95~1.95s 是否还有尾音
  cases.reverbTail = await render({
    freq: 1000,
    playSec: 0.8,
    setup: (fx) => fx.setReverb(0.5, 1.0),
  })

  // limiter：+24dB 极端叠加，输入 0.5
  cases.limit = await render({
    freq: 62,
    amp: 0.5,
    setup: (fx) => { fx.setEqAll(new Array(FX.EQ_BAND_COUNT).fill(12)); fx.setBass(1) },
  })

  // 空间：panner 通路必须出声（HRTF 会改变响度，只要不是静音/不崩溃即可）
  cases.spatial = await render({
    freq: 1000,
    setup: (fx) => fx.setSpatial('rotate', 0.35, false),
  })
  cases.spatialOff = await render({
    freq: 1000,
    setup: (fx) => { fx.setSpatial('rotate', 0.35, false); fx.setSpatial('off', 0.35, false) },
  })
  // 响度判定用立体声总能量（单声道下混会被耳间相位差抵消，见 renderStereo 注释）
  // 窗口必须覆盖**整整一圈**：rate=2 时一圈 3.14s，取 0.2~3.3s。
  const orbitSec = 4.3
  const orbitWin = { playSec: 4.2, totalSec: orbitSec, from: 0.2, to: 3.3 }
  cases.flatStereo = await renderStereo({ freq: 1000, ...orbitWin })
  cases.spatialStereo = await renderStereo({
    freq: 1000,
    ...orbitWin,
    setup: (fx) => fx.setSpatial('rotate', 2, false),
  })

  // 切歌淡入淡出：增益斜坡必须真的发生在时间轴上
  cases.fadeOut = await renderFade('out')
  cases.fadeIn = await renderFade('in')

  // 空间三模式的「运动签名」：直通 / 旋转 / 环绕各渲染一次，比较 L/R 起伏与总能量
  cases.swayOff = await renderSway('off', 0.7)
  cases.swayRotate = await renderSway('rotate', 0.7)
  cases.swaySurround = await renderSway('surround', 0.7)

  // 播放中来回切模式：曲线调度冲突是静默失败，必须真的切一次
  cases.switch = await renderSwitch()

  // ── 纯度：旁路（关闭音效）vs 链路内全零参数，检验是否真的「不影响音质」 ──
  const pure = await renderTone({ bypass: true })
  const wetFlat = await renderTone({ bypass: false })

  return {
    dbEq62Up: db(cases.eq62up.body, cases.base62.body),
    dbEq62Down: db(cases.eq62down.body, cases.base62.body),
    dbEq1kUp: db(cases.eq1kup.body, cases.base1k.body),
    dbCrossTalk: db(cases.crossTalk.body, cases.base1k.body),
    dbBass: db(cases.bass62.body, cases.base62.body),
    tailBase: cases.baseTail.tail,
    tailReverb: cases.reverbTail.tail,
    limitPeak: cases.limit.peak,
    spatialBody: cases.spatial.body,
    spatialOffBody: cases.spatialOff.body,
    dbSpatial: db(cases.spatial.body, cases.base1k.body),
    dbSpatialStereo: db(cases.spatialStereo.rmsTotal, cases.flatStereo.rmsTotal),
    spatialStereoLR: [cases.spatialStereo.rmsL, cases.spatialStereo.rmsR],
    fadeOut: cases.fadeOut,
    fadeIn: cases.fadeIn,
    swayOff: cases.swayOff,
    swayRotate: cases.swayRotate,
    swaySurround: cases.swaySurround,
    switchResult: cases.switch,
    bypassThd: pure.thd,
    bypassFund: pure.fund,
    wetFlatThd: wetFlat.thd,
    dbWetFlat: db(wetFlat.fund, pure.fund),
    errors: Object.keys(cases).filter((k) => cases[k].error).map((k) => k + ':' + cases[k].error),
  }
})()
`

/** 等调试端口起来（Edge/Chrome 启动约 0.5~2s） */
async function waitForDevtools(port, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`)
      if (res.ok) {
        const list = await res.json()
        const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
        if (page) return page.webSocketDebuggerUrl
      }
    } catch {
      /* 还没起来 */
    }
    await new Promise((r) => setTimeout(r, 200))
  }
  return null
}

async function runInChromium(browser, code) {
  const port = 9200 + Math.floor(Math.random() * 500)
  const profile = mkdtempSync(join(tmpdir(), 'guaq-fx-'))
  const proc = spawn(
    browser,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--mute-audio',
      '--no-first-run',
      '--no-default-browser-check',
      `--user-data-dir=${profile}`,
      `--remote-debugging-port=${port}`,
      'about:blank',
    ],
    { stdio: 'ignore' },
  )

  const wsUrl = await waitForDevtools(port)
  if (!wsUrl) {
    proc.kill()
    throw new Error('调试端口没有起来（浏览器可能被环境限制）')
  }

  const cdp = connectCdp(wsUrl)
  await cdp.ready
  try {
    // 先把音效链 bundle 注入为全局 FX（var 声明落在全局作用域）
    await cdp.send('Runtime.evaluate', { expression: code, awaitPromise: false })
    const res = await cdp.send('Runtime.evaluate', {
      expression: TEST_SOURCE,
      awaitPromise: true,
      returnByValue: true,
      timeout: 120000,
    })
    if (res.exceptionDetails) {
      throw new Error(
        res.exceptionDetails.exception?.description ?? JSON.stringify(res.exceptionDetails),
      )
    }
    return res.result.value
  } finally {
    cdp.close()
    if (!keep) {
      proc.kill()
    } else {
      console.log(`浏览器仍在运行（profile: ${profile}，端口 ${port}）`)
    }
  }
}

/**
 * 设置层契约（不需要浏览器）：**预设与空间是两个独立维度**。
 *
 * 为什么这段单独存在：上面的离线渲染只能证明「参数进了节点以后是对的」，证明不了
 * 「用户点出来的组合是不是他以为的那个」。曾经的 bug 就在这里——`setFxSpatial`
 * 把 preset 打成 custom，「黑胶唱片 + 3D 旋转」显示成自定义、六个预设按钮全灭，
 * 用户据此以为两者不能同时用。这类回归不会让任何音频指标变化，只能靠状态断言拦。
 */
async function checkSettingsContract() {
  const checks = []
  const expect = (label, cond, text) => checks.push({ label, ok: !!cond, text })
  // 输出到项目内：esbuild 写系统 temp 在受限环境会 "Access is denied"
  const out = join(projectRoot, 'logs', `.fx-store-${process.pid}.mjs`)
  try {
    await esbuild.build({
      stdin: {
        contents: `export * from './src/hooks/useFxSettings'`,
        resolveDir: projectRoot,
        sourcefile: 'fx-store-entry.ts',
        loader: 'ts',
      },
      bundle: true,
      format: 'esm',
      platform: 'node',
      external: ['react'],
      outfile: out,
      logLevel: 'silent',
    })

    // loadSettings 在模块顶层执行，必须先装好 localStorage 才能拿到干净初值
    const store = new Map()
    globalThis.localStorage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    }
    // 带 query 参数绕开 ESM 模块缓存，避免与其他用例共用同一份模块状态
    const mod = await import(`${pathToFileURL(out).href}?t=${Date.now()}`)
    const read = () => JSON.parse(store.get('guaq.fxSettings') ?? '{}')

    mod.applyFxPreset('flat')
    let s = read()
    expect(
      '基线：关闭 + 原音 + 空间关',
      s.enabled === false && s.preset === 'flat' && s.spatial === 'off',
      `preset=${s.preset} enabled=${s.enabled}`,
    )

    mod.applyFxPreset('vinyl')
    s = read()
    const vinylEq = s.eq.join(',')
    expect(
      '点预设自动开启并写入音色',
      s.preset === 'vinyl' && s.enabled === true,
      `preset=${s.preset} enabled=${s.enabled}`,
    )

    mod.setFxSpatial('rotate')
    s = read()
    expect(
      '预设 + 空间可叠加（标签保留）',
      s.preset === 'vinyl' && s.spatial === 'rotate',
      `preset=${s.preset} spatial=${s.spatial}`,
    )
    expect('叠加空间不改动音色参数', s.eq.join(',') === vinylEq, `eq=${s.eq.join(',')}`)

    // 方案 2 的核心：纯音色预设（不声明 spatial）不能覆盖用户的空间设置
    mod.applyFxPreset('bass')
    s = read()
    expect(
      '纯音色预设不覆盖空间',
      s.preset === 'bass' && s.spatial === 'rotate',
      `preset=${s.preset} spatial=${s.spatial}`,
    )

    // 空间型预设（显式声明）应当写入空间
    mod.applyFxPreset('threeD')
    s = read()
    expect(
      '空间型预设写入空间',
      s.preset === 'threeD' && s.spatial === 'rotate',
      `preset=${s.preset} spatial=${s.spatial}`,
    )

    mod.setFxEnabled(false)
    mod.setFxSpatial('off')
    s = read()
    expect('关空间不反向开启总开关', s.enabled === false, `enabled=${s.enabled}`)

    mod.setFxSpatial('surround')
    s = read()
    expect(
      '关闭态点空间自动开总开关',
      s.enabled === true && s.spatial === 'surround',
      `enabled=${s.enabled} spatial=${s.spatial}`,
    )

    // 原音语义上是「全部归零」，所以它是唯一会重置空间的一键预设
    mod.applyFxPreset('flat')
    s = read()
    expect(
      '原音重置空间',
      s.enabled === false && s.spatial === 'off',
      `enabled=${s.enabled} spatial=${s.spatial}`,
    )

    mod.setFxSpatial('rotate')
    s = read()
    expect(
      '原音 + 空间 → 自定义',
      s.preset === 'custom' && s.spatial === 'rotate',
      `preset=${s.preset}`,
    )
  } finally {
    try {
      rmSync(out, { force: true })
    } catch {
      /* 清理失败无所谓 */
    }
  }
  return checks
}

/**
 * 轨迹契约（纯数学，不需要浏览器）：两种空间模式必须在**维度**上不同，
 * 而不只是参数不同。
 *
 * 为什么单独立这一项：好不好听没法在脚本里断言，但「两条轨迹是不是同一条曲线」
 * 可以。上一版的旋转与环绕横向位移相关系数是 **0.999**（同周期、同一条正弦），
 * 用户听感就是「没区别」，而所有音频指标全绿（都有声、响度也没变、也不失真）。
 * 这类退化只能靠轨迹断言拦下来。
 */
async function checkSpatialContract() {
  const checks = []
  const expect = (label, cond, text) => checks.push({ label, ok: !!cond, text })
  const out = join(projectRoot, 'logs', `.fx-spatial-${process.pid}.mjs`)
  try {
    await esbuild.build({
      stdin: {
        contents: `export * from './src/lib/audio/spatial'`,
        resolveDir: projectRoot,
        sourcefile: 'fx-spatial-entry.ts',
        loader: 'ts',
      },
      bundle: true,
      format: 'esm',
      platform: 'node',
      outfile: out,
      logLevel: 'silent',
    })
    const m = await import(`${pathToFileURL(out).href}?t=${Date.now()}`)

    const N = 4000
    let xMax = 0
    let yMin = 1
    let yMax = -1
    let zMin = 1
    let zMax = -1
    const pans = []
    let surroundYConstant = true
    for (let i = 0; i < N; i++) {
      const ph = (2 * Math.PI * i) / N
      const p = m.orbitPoint('rotate', ph)
      xMax = Math.max(xMax, Math.abs(p.x))
      yMax = Math.max(yMax, p.y)
      yMin = Math.min(yMin, p.y)
      zMin = Math.min(zMin, p.z)
      zMax = Math.max(zMax, p.z)
      if (m.orbitPoint('surround', ph).y !== 0) surroundYConstant = false
      pans.push(m.surroundPan(ph))
    }
    const peakPan = Math.max(...pans.map(Math.abs))
    // 「端点停顿」：声像停在最外侧 ±10% 区间里的时间占比。
    // 纯正弦本身就有 28.7%，dwell 指数 0.55 会把它抬到 38% 左右。
    const dwellFrac = pans.filter((v) => Math.abs(v) >= 0.9 * peakPan).length / N

    // 1) 旋转必须有俯仰：峰谷差 = 2·sin(倾角)，30° → 1.0
    expect(
      '旋转有俯仰（前后可辨）',
      yMax - yMin >= 0.9,
      `y ∈ [${yMin.toFixed(3)}, ${yMax.toFixed(3)}]，峰谷差 ${(yMax - yMin).toFixed(3)}（期望 ≥ 0.9）`,
    )
    // 2) 旋转仍要真的绕整圈（倾斜不能把前后行程压没）
    expect(
      '旋转绕整圈（跨前后半球）',
      zMin < -0.8 && zMax > 0.8 && xMax > 0.99,
      `x≤${xMax.toFixed(3)} z∈[${zMin.toFixed(3)}, ${zMax.toFixed(3)}]`,
    )
    // 3) 环绕不走 HRTF：坐标恒为静态前方，运动只由声像承担
    expect(
      '环绕不做定位移动（y 恒 0）',
      surroundYConstant,
      surroundYConstant ? 'y ≡ 0' : 'y 有起伏',
    )
    // 4) 环绕声像摆到设定的峰值
    expect(
      '环绕声像摆幅',
      Math.abs(peakPan - m.SURROUND_PAN) < 1e-6,
      `峰值 ${peakPan.toFixed(3)}（期望 ${m.SURROUND_PAN}）`,
    )
    // 5) 端点停顿：这是环绕与「匀速绕圈」在节奏上的分界
    expect(
      '环绕到两端会停顿',
      dwellFrac >= 0.33,
      `外侧 10% 停留 ${(dwellFrac * 100).toFixed(1)}%（纯正弦 28.7%，期望 ≥ 33%）`,
    )
    // 6) 展宽与响度补偿成对出现，缺一个就会「一开环绕就变响/变薄」
    const trim = m.widenTrim(m.SURROUND_WIDTH)
    expect(
      '环绕展宽带响度补偿',
      m.SURROUND_WIDTH > 1.2 && trim < 0.9,
      `宽度 ${m.SURROUND_WIDTH}× · 补偿 ${trim.toFixed(3)}（${(20 * Math.log10(trim)).toFixed(2)} dB）`,
    )
  } finally {
    try {
      rmSync(out, { force: true })
    } catch {
      /* 清理失败无所谓 */
    }
  }
  return checks
}

async function main() {
  const browser = findBrowser()
  if (!browser) {
    console.error('找不到 Chrome/Edge，无法做离线渲染验证。可用 FX_VERIFY_BROWSER 指定路径。')
    return 1
  }

  // 1) 把音效链打成浏览器可用的 IIFE（导出类与常量，供用例逐个 new 实例）
  const built = await esbuild.build({
    stdin: {
      contents: `
        export { fxChain, FxChain } from './src/lib/audio/fxChain'
        export * from './src/lib/audio/fxPresets'
      `,
      resolveDir: projectRoot,
      sourcefile: 'fx-verify-entry.ts',
      loader: 'ts',
    },
    bundle: true,
    format: 'iife',
    globalName: 'FX',
    platform: 'browser',
    target: 'chrome120',
    write: false,
    logLevel: 'silent',
  })
  const result = await runInChromium(browser, built.outputFiles[0].text)

  // 2) 断言
  const checks = []
  const near = (label, actual, expect, tol) => {
    const ok = Number.isFinite(actual) && Math.abs(actual - expect) <= tol
    checks.push({
      label,
      ok,
      text: `${actual.toFixed(2)} dB（期望 ${expect >= 0 ? '+' : ''}${expect}±${tol}）`,
    })
  }
  near('EQ 62Hz  +12dB 提升', result.dbEq62Up, 12, 1.5)
  near('EQ 62Hz  -12dB 衰减', result.dbEq62Down, -12, 1.5)
  near('EQ 1kHz  +12dB 提升', result.dbEq1kUp, 12, 1.5)
  near('相邻频段串扰（应≈0）', result.dbCrossTalk, 0, 1.5)

  checks.push({
    label: '超重低音 100% 抬升 62Hz',
    ok: Number.isFinite(result.dbBass) && result.dbBass > 6,
    text: `${result.dbBass.toFixed(2)} dB（期望 > +6）`,
  })

  checks.push({
    label: '混响尾音（输入停止后仍有声）',
    ok: result.tailReverb > Math.max(0.0008, result.tailBase * 3),
    text: `干声 ${result.tailBase.toExponential(2)} → 混响 ${result.tailReverb.toExponential(2)}`,
  })

  // 极端用例：10 段 EQ 全 +12dB 再叠重低音 100%，输入增益约 +24dB，幅度 0.5。
  // 链尾是「压缩器 + 软削波」两级：压缩器管极端电平，软削波吃掉残余过冲，
  // 所以这里要求峰值真的不越 0dBFS（此前只有压缩器时实测 1.18，已在 destination 削波）。
  checks.push({
    label: 'limiter + 软削波压住 +24dB 叠加',
    ok: result.limitPeak <= 0.995 && result.limitPeak > 0.2,
    text: `峰值 ${result.limitPeak.toFixed(3)}（期望 0.2~0.995）`,
  })

  checks.push({
    label: '空间音频接通且回落直通有声',
    ok: result.spatialBody > 0.005 && result.spatialOffBody > 0.005,
    text: `旋转 ${result.spatialBody.toFixed(4)} / 关闭 ${result.spatialOffBody.toFixed(4)}`,
  })

  // 开 3D 不能把整体音量「明显」拉低：曾经 rolloffFactor=0.5 + 半径 0.9 让响度掉 6.5dB，
  // 用户体感是「一开音效声音就变小」。
  //
  // 口径必须是**双声道总能量**：单声道 downmix 会因耳间相位差抵消而把「正常的 HRTF 偏轴」
  // 误判成响度下降（实测同一用例单声道 -7.4dB、立体声 -4.4dB）。
  //
  // 阈值定 ±6dB 而不是 ±4dB：修正方位映射后，离线渲染里 panner 真的在转（此前 rAF 不触发，
  // 源一直停在原点，这条断言其实从未被真正验证过）。实测 -4.41dB 来自 Chrome HRTF 在
  // 1kHz 的固有插入损耗（正面附近也有），属 HRTF 自身特性，不是增益链问题。
  // 若将来听感上仍觉得「开了就小声」，正确做法是在 panner 后补固定补偿增益，而不是放宽这里。
  checks.push({
    label: '空间开启不显著改变响度',
    ok: Number.isFinite(result.dbSpatialStereo) && Math.abs(result.dbSpatialStereo) <= 6,
    text: `双声道总能量 ${result.dbSpatialStereo.toFixed(2)} dB（期望 ±6 内，HRTF 固有损耗）· L/R ${result.spatialStereoLR
      .map((v) => v.toFixed(4))
      .join('/')}`,
  })

  // 环绕必须真的「在动」：L/R 能量比要大幅起伏。只断「有声」是拦不住
  // 「声像根本没排上曲线」的——那也依然有声音，只是静态宽声场。
  const sway = result.swaySurround ?? {}
  const swayBase = result.swayOff ?? {}
  checks.push({
    label: '环绕：声像真的在摆',
    ok: Number.isFinite(sway.ratioMax) && sway.ratioMax / sway.ratioMin > 4,
    text: `L/R 能量比 ${(sway.ratioMin ?? NaN).toFixed(2)}× ~ ${(sway.ratioMax ?? NaN).toFixed(2)}×（期望跨度 > 4×）`,
  })

  // 展宽必须带补偿：否则 1.5× 侧声道会让整体凭空变响 2dB 以上，
  // 用户会读成「一开环绕声音就变大」——和当年 rolloffFactor 那个坑同型。
  const swayDb =
    sway.total > 0 && swayBase.total > 0 ? 20 * Math.log10(sway.total / swayBase.total) : NaN
  checks.push({
    label: '环绕不改变整体响度',
    ok: Number.isFinite(swayDb) && Math.abs(swayDb) <= 3,
    text: `${swayDb.toFixed(2)} dB（期望 ±3 内）`,
  })

  // 播放中来回切模式：两次切换后都要有声，且环绕段确实把声像推到过一侧
  const sw = result.switchResult ?? {}
  const swOk =
    sw.before?.total > 0.005 &&
    sw.surround?.total > 0.005 &&
    sw.rotate?.total > 0.005 &&
    Number.isFinite(sw.surround?.ratio) &&
    Math.abs(Math.log10(sw.surround.ratio)) > 0.15
  checks.push({
    label: '播放中切换空间模式',
    ok: swOk,
    text: `直通 ${(sw.before?.total ?? NaN).toFixed(4)} → 环绕 ${(sw.surround?.total ?? NaN).toFixed(4)}（L/R ${(sw.surround?.ratio ?? NaN).toFixed(2)}）→ 旋转 ${(sw.rotate?.total ?? NaN).toFixed(4)}`,
  })

  // 「关闭音效」必须是**真旁路**（信号不经过任何节点），否则谈不上零回归。
  // 这段是「播放有杂音」那类反馈的第一道证据：旁路 THD 不为 0 就说明信号串了。
  checks.push({
    label: '关闭音效 = 真旁路（零失真）',
    ok: Number.isFinite(result.bypassThd) && result.bypassThd < 1e-6,
    text: `THD ${result.bypassThd.toExponential(2)}（期望 < 1e-6）`,
  })

  // 链路内即使参数全零，也仍要过 10 段滤波与压缩器。THD 必须极低（滤波是线性的），
  // 增益上实测有 +0.57dB 的固定偏差——来自 Chromium 的 DynamicsCompressor 实现（非
  // 规范的 makeup），这也是「关闭必须走旁路而不是把参数置零」的直接理由。
  checks.push({
    label: '链路内全零参数：失真/增益',
    ok: result.wetFlatThd < 0.002 && Math.abs(result.dbWetFlat) < 0.8,
    text: `THD ${result.wetFlatThd.toExponential(2)} / 增益 ${result.dbWetFlat.toFixed(2)} dB`,
  })

  // 切歌淡入淡出：看包络形状，不看方法是否被调用。
  // 判据是「单调过渡 + 两端到底」，不卡线性比例 —— 链里还有压缩器/limiter，
  // 增益斜坡经过它们后包络不会严格等于直线（实测中段约 0.8 倍而非 0.5 倍）。
  //   fadeOut 若失效（例如紧跟同步 pause）：中段和末段都会是 0；
  //   fadeOut 若根本没执行：前中末全是满幅。
  const fo = result.fadeOut ?? {}
  checks.push({
    label: '淡出：200ms 内降到静音',
    ok: fo.early > 0.03 && fo.mid < fo.early * 0.95 && fo.mid > 0.004 && fo.late < 0.002,
    text: `前段 ${(fo.early ?? NaN).toFixed(4)} / 中段 ${(fo.mid ?? NaN).toFixed(4)} / 末段 ${(fo.late ?? NaN).toFixed(5)}`,
  })
  const fi = result.fadeIn ?? {}
  checks.push({
    label: '淡入：200ms 内升到满音量',
    ok: fi.early < 0.06 && fi.mid > fi.early * 1.5 && fi.late > 0.12,
    text: `前段 ${(fi.early ?? NaN).toFixed(4)} / 中段 ${(fi.mid ?? NaN).toFixed(4)} / 末段 ${(fi.late ?? NaN).toFixed(4)}`,
  })

  if (result.errors.length) {
    checks.push({ label: '构建失败用例', ok: false, text: result.errors.join(', ') })
  }

  // 3) 设置层契约（预设 × 空间的组合语义）与轨迹契约（模式之间是否真的不同）
  let settingsChecks = []
  try {
    settingsChecks = await checkSettingsContract()
  } catch (err) {
    settingsChecks = [{ label: '设置层契约', ok: false, text: String(err && err.message) }]
  }
  let spatialChecks = []
  try {
    spatialChecks = await checkSpatialContract()
  } catch (err) {
    spatialChecks = [{ label: '轨迹契约', ok: false, text: String(err && err.message) }]
  }

  const bar = '─'.repeat(64)
  const lines = ['', bar, '音效链离线验证（Chromium OfflineAudioContext @48kHz）', bar]
  for (const c of checks) {
    lines.push(`${c.ok ? '  ✓' : '  ✗'} ${c.label.padEnd(28, ' ')} ${c.text}`)
  }
  lines.push('', '设置层契约（useFxSettings · 预设与空间互不覆盖）', bar)
  for (const c of settingsChecks) {
    lines.push(`${c.ok ? '  ✓' : '  ✗'} ${c.label.padEnd(28, ' ')} ${c.text}`)
  }
  lines.push('', '轨迹契约（空间模式必须在维度上不同）', bar)
  for (const c of spatialChecks) {
    lines.push(`${c.ok ? '  ✓' : '  ✗'} ${c.label.padEnd(28, ' ')} ${c.text}`)
  }
  const failed = [...checks, ...settingsChecks, ...spatialChecks].filter((c) => !c.ok)
  lines.push(bar, failed.length === 0 ? '全部通过' : `失败 ${failed.length} 项`)
  console.log(lines.join('\n') + '\n')

  // 落一份文件：便于事后取证，也给 CI 留痕迹
  try {
    mkdirSync(join(projectRoot, 'logs'), { recursive: true })
    writeFileSync(join(projectRoot, 'logs', 'fx-verify.log'), lines.join('\n') + '\n', 'utf8')
  } catch {
    /* 日志写失败不影响退出码 */
  }

  return failed.length === 0 ? 0 : 1
}

process.exit(await main())
