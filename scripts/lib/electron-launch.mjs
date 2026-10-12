// 受限环境下的 Electron / Chromium 启动适配（排障脚本共用）。
//
// 抽出来的原因：项目里 7 个 CDP 排障脚本各自 spawn electron.exe，全都踩同样三个坑，
// 每修一处就要改 7 个文件。统一收在这里，脚本只调 launchElectron()。
//
// 三个坑（都真实踩过）：
//  1. ELECTRON_RUN_AS_NODE：外层宿主/IDE 若设了这个变量，Electron 退化成纯 Node，
//     会把 --no-sandbox / --remote-debugging-port 等 Chromium 开关全当「bad option」
//     拒绝并立即退出，表现为「调试端口未就绪」。
//  2. Chromium 自身沙箱：容器/受限宿主里创建 mojo 平台通道会被拒，Electron 以
//     STATUS_BREAKPOINT(0x80000003 / -2147483645) 静默崩掉，且不打印任何错误。
//     加 --no-sandbox 即可（只影响本地排障，不影响产品行为）。
//  3. 控制台代码页：主进程日志是中文、Node 按 UTF-8 写出，中文 Windows 控制台默认
//     936(GBK)，直接看是乱码；Windows 下先切 65001。
import { spawn } from 'node:child_process'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
/** electron 包导出可执行文件绝对路径 */
export const ELECTRON_BIN = require('electron')

/** Chromium 沙箱初始化失败的典型退出码（STATUS_BREAKPOINT 等） */
const CRASH_CODES = new Set([-2147483645, 0x80000003, 3221225477])

/** 把控制台代码页切到 UTF-8，让中文日志可读（Windows only，失败静默） */
export function ensureUtf8Console() {
  if (process.platform !== 'win32') return
  try {
    execFileSync('cmd', ['/c', 'chcp 65001'], { stdio: 'ignore' })
  } catch {
    /* chcp 不可用不影响运行，只是日志可能显示为乱码 */
  }
}

/** 复制一份环境变量并剔除 ELECTRON_RUN_AS_NODE，避免 Electron 退化成纯 Node */
export function electronEnv(extra = {}) {
  const env = { ...process.env, ...extra }
  delete env.ELECTRON_RUN_AS_NODE
  return env
}

/**
 * 启动 Electron 并等它可调试（或崩溃）。
 *
 * 策略：先按调用方给的参数启动；若「秒退且退出码是崩溃码」，自动补 --no-sandbox
 * 重试一次。这样带沙箱能用的环境不受影响，受限环境也能自动跑起来。
 *
 * @param {object} opts
 * @param {string} [opts.cwd]        工作目录（默认 process.cwd()）
 * @param {number} [opts.port]       远程调试端口；给了就加 --remote-debugging-port
 * @param {string[]} [opts.args]     额外参数（会插在 '.' 之前）
 * @param {boolean} [opts.forceNoSandbox] 跳过首次尝试，直接 --no-sandbox
 * @param {'ignore'|'inherit'|'pipe'} [opts.stdio] 默认 'ignore'
 * @returns {Promise<{child: import('node:child_process').ChildProcess, noSandbox: boolean}>}
 */
export async function launchElectron(opts = {}) {
  const {
    cwd = process.cwd(),
    port,
    args = [],
    forceNoSandbox = process.env.GUAQ_NO_SANDBOX === '1',
    stdio = 'ignore',
  } = opts

  ensureUtf8Console()

  const base = [...(port ? [`--remote-debugging-port=${port}`] : []), ...args, '.']

  const attempt = (useNoSandbox) => {
    const argv = [...(useNoSandbox ? ['--no-sandbox'] : []), ...base]
    const child = spawn(ELECTRON_BIN, argv, { cwd, stdio, env: electronEnv() })
    return child
  }

  if (forceNoSandbox) {
    return { child: attempt(true), noSandbox: true }
  }

  const child = attempt(false)

  // 等 3 秒判断是否「启动即崩」；崩了就换 --no-sandbox 重试
  const crashed = await new Promise((resolve) => {
    let settled = false
    const done = (v) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(v)
    }
    const timer = setTimeout(() => done(false), 3000)
    child.once('error', () => done(true))
    child.once('exit', (code) => done(CRASH_CODES.has(code)))
  })

  if (!crashed) return { child, noSandbox: false }

  try {
    child.kill()
  } catch {
    /* 已退出 */
  }
  return { child: attempt(true), noSandbox: true }
}

/**
 * 轮询等待 CDP HTTP 端点就绪。
 * @param {string} url  形如 http://127.0.0.1:9222/json/list
 */
export async function waitForCdp(url, tries = 80, intervalMs = 300) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url)
      if (r.ok) return await r.json()
    } catch {
      /* 还没起来 */
    }
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  throw new Error(`调试端口未就绪: ${url}`)
}
