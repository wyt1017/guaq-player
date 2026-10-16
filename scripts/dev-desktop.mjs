// 桌面端开发启动器：把「在本机/受限环境里跑起 Electron」需要的三处环境适配收在一处。
//
// 为什么需要它（三个真实踩过的坑）：
//  1. 控制台代码页：主进程日志（[dbg]/[resolve]/[stream]）全为中文，Node 按 UTF-8 写出，
//     而中文 Windows 控制台默认代码页是 936(GBK)，直接看就是一串「鎾斁閾捐矾」乱码。
//     这里在 Windows 上先把代码页切到 65001(UTF-8)，与「诊断播放.bat」的做法一致。
//  2. ELECTRON_RUN_AS_NODE：外层若带着这个变量（某些宿主/IDE 会设），Electron 会退化成
//     纯 Node，把 --no-sandbox 之类的 Chromium 开关全当「bad option」拒绝并直接退出。
//     这里显式剔除。
//  3. Chromium 自身沙箱：受限环境（容器/沙箱宿主）里创建 mojo 平台通道会被拒，
//     Electron 以 STATUS_BREAKPOINT(0x80000003) 静默崩掉。先按默认（带沙箱）启动，
//     若秒退且是崩溃码，则自动加 --no-sandbox 重试一次。
//
//  4. 日志去向：`stdio: 'inherit'` 在本机实测**拿不到主进程日志**——electron.exe 是
//     GUI 子系统程序，经 npm 的 cmd 外壳再继承控制台句柄时，主进程 stdout 不会出现在
//     调用方终端里（终端只剩本脚本自己打的两行）。改为 `pipe` 后既原样转发到终端，
//     又同步写一份到 logs/dev-desktop.log；再加上主进程自己的 userData/logs/main.log，
//     终端看不到时至少有两条事后取证的路。
//
// 用法：npm run dev:desktop
//   GUAQ_NO_SANDBOX=1  npm run dev:desktop   # 直接跳过第一次尝试，始终 --no-sandbox
//   GUAQ_LOG=0         npm run dev:desktop   # 静音主进程 [dbg] 日志
import { spawn } from 'node:child_process'
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
/** electron 包导出的是可执行文件绝对路径 */
const electronBin = require('electron')

const isWindows = process.platform === 'win32'
const extraArgs = process.argv.slice(2)

// ── 0) 日志文件：与终端输出双写 ──
const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const LOG_DIR = join(projectRoot, 'logs')
const LOG_FILE = join(LOG_DIR, 'dev-desktop.log')
/**
 * 日志体积上限。**这里必须有上限**：`tee` 转发的是子进程原始 stdout，
 * 而 Chromium 的某些警告会内嵌超大字符串（实测一条 `MediaImage src exceeds
 * maximum URL length` 带 7.7MB 的 base64 封面，28 条就把本文件撑到 91MB）。
 * 根因已在 `electron/window.ts` 限长修掉，但日志文件本身不能再无上限增长——
 * 它是排障用的短期产物，保留最近一段远比无限追加有用。
 */
const MAX_LOG_BYTES = 8 * 1024 * 1024
let logDirReady = false
let logBytes = 0

/** 同步追加写日志：进程被 exit 掐断也不会丢缓冲（流式写会） */
function logLine(text) {
  try {
    if (!logDirReady) {
      mkdirSync(LOG_DIR, { recursive: true })
      logDirReady = true
      // 承接上次运行留下的体积：超限就清空，避免「一打开就是几十 MB」
      try {
        logBytes = statSync(LOG_FILE).size
      } catch {
        logBytes = 0
      }
    }
    if (logBytes + text.length > MAX_LOG_BYTES) {
      writeFileSync(LOG_FILE, '')
      logBytes = 0
    }
    appendFileSync(LOG_FILE, text)
    logBytes += text.length
  } catch {
    /* 日志写不进去不影响启动 */
  }
}

// ── 1) 控制台代码页切到 UTF-8，让中文日志正常显示 ──
if (isWindows) {
  try {
    execFileSync('cmd', ['/c', 'chcp 65001'], { stdio: 'ignore' })
  } catch {
    /* chcp 不可用不影响启动，只是日志可能显示为乱码 */
  }
}

// ── 2) 剔除 ELECTRON_RUN_AS_NODE，避免 Electron 退化成纯 Node ──
const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE

const forceNoSandbox = env.GUAQ_NO_SANDBOX === '1'
/** STATUS_BREAKPOINT：Chromium 沙箱在受限环境下初始化失败时的典型退出码 */
const CRASH_CODES = new Set([-2147483645, 0x80000003, 3221225477])

/**
 * 启动一次 Electron，返回 { code, signal, exitedFast }。
 * exitedFast 用于区分「启动即崩」与「用户正常关窗退出」。
 */
function launch(useNoSandbox) {
  return new Promise((resolve) => {
    const args = [...(useNoSandbox ? ['--no-sandbox'] : []), '.', ...extraArgs]
    // stdout/stderr 用 pipe 而不是 inherit：见文件头「日志去向」。
    // stdin 仍走 inherit，避免 Electron 侧读不到 TTY 时行为变化。
    const child = spawn(electronBin, args, { stdio: ['inherit', 'pipe', 'pipe'], env })
    const startedAt = Date.now()
    let settled = false

    const banner = `\n[dev-desktop] ── 启动 Electron${useNoSandbox ? '（--no-sandbox）' : ''} pid=${child.pid ?? '?'} ${new Date().toISOString()} ──\n`
    logLine(banner)
    process.stdout.write(banner)

    /** 把子进程某一路输出同时转发到终端与日志文件 */
    const tee = (stream, sink) => {
      stream.setEncoding('utf8')
      stream.on('data', (chunk) => {
        sink.write(chunk)
        logLine(chunk)
      })
    }
    if (child.stdout) tee(child.stdout, process.stdout)
    if (child.stderr) tee(child.stderr, process.stderr)

    child.on('error', (e) => {
      if (settled) return
      settled = true
      const msg = `[dev-desktop] 启动 Electron 失败: ${e.message}\n`
      console.error(msg.trimEnd())
      logLine(msg)
      resolve({ code: -1, signal: null, exitedFast: true, spawnError: true })
    })

    child.on('exit', (code, signal) => {
      if (settled) return
      settled = true
      const elapsed = Date.now() - startedAt
      logLine(`[dev-desktop] Electron 退出 code=${code} signal=${signal} 存活=${elapsed}ms\n`)
      resolve({ code, signal, exitedFast: elapsed < 3000 })
    })
  })
}

if (forceNoSandbox) {
  console.log('[dev-desktop] GUAQ_NO_SANDBOX=1 → 直接使用 --no-sandbox')
}
console.log(`[dev-desktop] 日志双写：${LOG_FILE}`)
logLine(
  `\n[dev-desktop] 会话开始 ${new Date().toISOString()} argv=${extraArgs.join(' ') || '(无)'}\n`,
)

const first = await launch(forceNoSandbox)

if (!forceNoSandbox && (first.spawnError || (first.exitedFast && CRASH_CODES.has(first.code)))) {
  console.log(
    `\n[dev-desktop] Electron 启动即退出（code=${first.code}）——` +
      '多半是 Chromium 自身沙箱在当前环境无法创建平台通道。\n' +
      '[dev-desktop] 自动改用 --no-sandbox 重试一次…\n',
  )
  const second = await launch(true)
  process.exit(second.code ?? 0)
}

process.exit(first.code ?? 0)
