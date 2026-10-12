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
// 用法：npm run dev:desktop
//   GUAQ_NO_SANDBOX=1  npm run dev:desktop   # 直接跳过第一次尝试，始终 --no-sandbox
import { spawn } from 'node:child_process'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
/** electron 包导出的是可执行文件绝对路径 */
const electronBin = require('electron')

const isWindows = process.platform === 'win32'
const extraArgs = process.argv.slice(2)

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
    const child = spawn(electronBin, args, { stdio: 'inherit', env })
    const startedAt = Date.now()
    let settled = false

    child.on('error', (e) => {
      if (settled) return
      settled = true
      console.error('[dev-desktop] 启动 Electron 失败:', e.message)
      resolve({ code: -1, signal: null, exitedFast: true, spawnError: true })
    })

    child.on('exit', (code, signal) => {
      if (settled) return
      settled = true
      const elapsed = Date.now() - startedAt
      resolve({ code, signal, exitedFast: elapsed < 3000 })
    })
  })
}

if (forceNoSandbox) {
  console.log('[dev-desktop] GUAQ_NO_SANDBOX=1 → 直接使用 --no-sandbox')
}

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
