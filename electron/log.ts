// 主进程调试日志：DBG 集中开关，避免长期留脏输出。
//
// 为什么除了 console 还要写文件（2026-10-16 实测踩坑）：
//   Windows 上 Electron 主进程的 stdout 能否出现在「调用方终端」里，同时受
//   「electron.exe 是 GUI 子系统程序」「控制台句柄继承」「npm 外面还套了一层
//   cmd」三件事影响。本机实测 `npm run dev:desktop` 下控制台**只看到
//   dev-desktop.mjs 自己打的两行**，主进程的 [dbg] 一行都看不到——
//   取源耗时、via 渠道、下载字节数全在 [dbg] 里，看不到就等于没有埋点。
//   因此日志一律**同时**落到 userData 下的文件：终端是否接管输出都能事后取证，
//   并且顺带覆盖了打包版——打包版根本没有终端可看。
//
// 开关：GUAQ_LOG=0 可一键静音（只关控制台与文件输出，不影响业务）。
import { app } from 'electron'
import { appendFileSync, mkdirSync, statSync, truncateSync } from 'node:fs'
import { join } from 'node:path'
import { format } from 'node:util'

const DBG = process.env.GUAQ_LOG !== '0'

/** 单个日志文件上限：超过即截断重写，避免长期挂着把磁盘写满 */
const MAX_LOG_BYTES = 2 * 1024 * 1024

let logDir: string | null = null
let logFile: string | null = null
let dirReady = false
let headerWritten = false

/**
 * 日志路径必须**惰性求值**：main.ts 的 `app.setPath('userData', …)` 写在 import
 * 语句之后，而 ES 模块 import 会被提升到文件顶部先执行。若在模块顶层就把
 * `app.getPath('userData')` 固化成常量，拿到的是 Electron 默认的
 * %APPDATA%\<productName>，setPath 再也改不动它——日志会跑到系统目录去，
 * 与 audioCache.getAudioCacheDir 是同一个坑。
 */
function resolveLogPaths(): void {
  if (logFile !== null) return
  try {
    logDir = join(app.getPath('userData'), 'logs')
    logFile = join(logDir, 'main.log')
  } catch {
    // app 尚未就绪等异常情况下退化为「只打控制台」
    logDir = null
    logFile = ''
  }
}

/** 主进程日志文件绝对路径（未启用或不可用时为空串） */
export function getLogFilePath(): string {
  resolveLogPaths()
  return logFile ?? ''
}

function writeLine(line: string): void {
  resolveLogPaths()
  if (!logFile || !logDir) return
  try {
    if (!dirReady) {
      mkdirSync(logDir, { recursive: true })
      dirReady = true
    }
    if (!headerWritten) {
      headerWritten = true
      appendFileSync(
        logFile,
        `\n===== GUAQ 主进程日志 ${new Date().toISOString()} pid=${process.pid} =====\n`,
      )
    }
    try {
      // 超限截断：只保留最近一段，不做多文件轮转（诊断场景够用）
      if (statSync(logFile).size > MAX_LOG_BYTES) truncateSync(logFile, 0)
    } catch {
      /* 首次写入时文件还不存在，忽略 */
    }
    appendFileSync(logFile, `${line}\n`)
  } catch {
    /* 日志写盘失败绝不能影响播放主流程 */
  }
}

export function dlog(...args: unknown[]): void {
  if (!DBG) return
  console.log('[dbg]', ...args)
  // 用 util.format 走与 console.log 完全一致的 %s/%o/%j 占位符替换，
  // 保证文件里那行和终端里那行是同一段文本。
  writeLine(`[dbg] ${format(...args)}`)
}
