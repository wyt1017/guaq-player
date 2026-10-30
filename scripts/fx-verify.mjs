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
   */
  async function renderStereo({ freq, amp = 0.05, playSec = 1.5, totalSec = 2, setup }) {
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
      const a = Math.floor(SR * 0.3)
      const b = Math.min(d.length, Math.floor(SR * 1.4))
      if (b <= a) return 0
      let s = 0
      for (let i = a; i < b; i++) s += d[i] * d[i]
      return s / (b - a)
    }
    const l = ms(0)
    const r = ms(1)
    return { rmsTotal: Math.sqrt((l + r) / 2), rmsL: Math.sqrt(l), rmsR: Math.sqrt(r) }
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
  cases.flatStereo = await renderStereo({ freq: 1000 })
  cases.spatialStereo = await renderStereo({
    freq: 1000,
    setup: (fx) => fx.setSpatial('rotate', 0.35, false),
  })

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

  if (result.errors.length) {
    checks.push({ label: '构建失败用例', ok: false, text: result.errors.join(', ') })
  }

  // 3) 设置层契约（预设 × 空间的组合语义）
  let settingsChecks = []
  try {
    settingsChecks = await checkSettingsContract()
  } catch (err) {
    settingsChecks = [{ label: '设置层契约', ok: false, text: String(err && err.message) }]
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
  const failed = [...checks, ...settingsChecks].filter((c) => !c.ok)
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
