// 打包编排：一条命令跑完「渲染层构建 → 主进程构建 → electron-builder 出包」。
//
// 为什么要这个脚本（替代 `npm run build && npm run pack` 的链式写法）：
// 1. 链式 npm 脚本里，第二个 npm 所在的子 shell 常常丢了 node 的 PATH，
//    electron-builder 拉起辅助子进程时直接 exit 127（command not found）。
//    这里统一用 process.execPath 启动 Node，并把 node 所在目录前置进 PATH。
// 2. 每一步的退出码集中判断，失败立即中断并打印是哪一步挂了，不再看一堆混在一起的输出。
//
// 用法：
//   node scripts/package.mjs               # 出 NSIS 安装包（输出到 build.directories.output）
//   node scripts/package.mjs --dir         # 只出免安装目录（win-unpacked）
//   node scripts/package.mjs --out=rel-x   # 临时换输出目录（绕开被占用的旧产物）
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const isDirBuild = process.argv.includes('--dir')
// --out=<dir>：临时指定输出目录，用于绕开release*/ 下被文件监视器占用的旧 app.asar
const outOverride = process.argv.find((a) => a.startsWith('--out='))?.slice('--out='.length)

// ---- 关键修复：把当前 Node 所在目录前置进 PATH ----
// electron-builder 内部会用 `node` 这个名字拉子进程；链式 npm 脚本会丢掉它，导致 127。
const nodeBinDir = dirname(process.execPath)
process.env.PATH = `${nodeBinDir}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH ?? ''}`

const tscBin = join(root, 'node_modules/typescript/bin/tsc')
const viteBin = join(root, 'node_modules/vite/bin/vite.js')
const builderBin = join(root, 'node_modules/electron-builder/cli.js')
const electronBuildScript = join(root, 'scripts/build-electron.mjs')

/** 用当前 Node 可执行文件跑一个脚本，失败即整体失败 */
function run(label, args, startedAt = Date.now()) {
  console.log(`\n[package] ▶ ${label}`)
  const result = spawnSync(process.execPath, args, {
    cwd: root,
    stdio: 'inherit',
    env: process.env,
    // 0.5s 的空 stdin 让子进程不会因为等输入而挂住
    windowsHide: false,
  })
  if (result.error) {
    console.error(`[package] ✗ ${label} 启动失败：${result.error.message}`)
    process.exit(1)
  }
  if (result.status !== 0) {
    console.error(`[package] ✗ ${label} 失败（退出码 ${result.status}）`)
    process.exit(result.status ?? 1)
  }
  console.log(`[package] ✓ ${label}（${((Date.now() - startedAt) / 1000).toFixed(1)}s）`)
}

const allStart = Date.now()

run('渲染层类型检查（tsc -b）', [tscBin, '-b'])
run('渲染层构建（vite build）', [viteBin, 'build'])
run('主进程类型检查（tsc --noEmit）', [tscBin, '-p', 'tsconfig.electron.json', '--noEmit'])
run('主进程构建（build-electron）', [electronBuildScript])

const builderArgs = [
  builderBin,
  ...(isDirBuild ? ['--dir'] : []),
  ...(outOverride ? [`-c.directories.output=${outOverride}`] : []),
  '--publish',
  'never',
]
run('electron-builder 出包', builderArgs)

// ---- 收尾 1：把产物文件的完整性级别刷回「中」 ----
// 背景（真实踩过的坑）：若打包进程本身运行在低完整性级别（例如被某些沙箱/受控环境托管），
// 它产出的所有文件都会继承 `Mandatory Label\Low Mandatory Level` 标签。
// Windows 创建进程时取 min(令牌, 文件) —— 双击这种**带 Low 标签的安装包**，安装器会以低完整性运行：
//   · 它的临时目录会落到 `%TEMP%\Low\`；
//   · 低完整性进程不能写中完整性目录（no-write-up），装到 D:\xxx 这类目录会一律 Access denied，
//     表现是「目标文件夹访问被拒绝」，或复制重试 5 次后弹出**文案完全无关**的「GUAQ 无法关闭」；
//   · 装出来的 GUAQ.exe 同样带 Low 标签，运行时写不了 %APPDATA%，听歌历史/收藏会静默写不进去。
// 所以这里统一把产物刷成 Medium，保证「双击即正常安装 / 安装后能写用户数据」。
function normalizeIntegrity(outDir) {
  if (process.platform !== 'win32') return
  const icacls = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'icacls.exe')
  const r = spawnSync(icacls, [outDir, '/setintegritylevel', '(OI)(CI)M', '/T', '/C'], {
    cwd: root,
    encoding: 'utf8',
  })
  if (r.status === 0) console.log(`[package] ✓ 完整性级别已刷为中（${outDir}）`)
  else console.warn(`[package] ⚠ 完整性级别处理失败（可忽略，但双击安装可能被拒）：${r.stdout || r.stderr}`)
}

// ---- 收尾 2：报出产物绝对路径，便于直接去目录里取安装包 ----
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const outDirPattern = outOverride ?? pkg?.build?.directories?.output ?? 'dist'
const outRel = outDirPattern.replace(/\$\{version\}/g, pkg.version)
const outAbs = resolve(root, outRel)

normalizeIntegrity(outAbs)

console.log(`\n[package] ✅ 全部完成（${((Date.now() - allStart) / 1000).toFixed(1)}s）`)
console.log(`[package] 产物目录：${outAbs}`)
const relToRoot = relative(root, outAbs)
if (!relToRoot.startsWith('..')) {
  console.warn(
    `[package] ⚠ 产物目录仍在项目内（${relToRoot}）。` +
      '若项目目录被文件监视器盯上，下次打包可能因 app.asar 被占用而失败，' +
      '建议把 build.directories.output 移出项目目录。',
  )
}
