// 打包主进程：用 esbuild 把 electron/ 与 server/ 打成两个自包含的 CommonJS 文件。
//
// 为什么不用 tsc 直接输出：
// 1. @meting/core 只提供 ESM，CommonJS 里 require() 会抛 ERR_REQUIRE_ESM；
// 2. 根 package.json 是 "type": "module"，tsc 产出的 .js 也会被当成 ESM。
// esbuild 直接产出 bundle + 正确的模块格式，一次解决两个问题。
//
// 产物：
//   dist-electron/main.js     主进程入口（package.json 的 main 指向这里）
//   dist-electron/preload.cjs  preload，必须是 .cjs 以确保按 CommonJS 加载
import { build } from 'esbuild'
import { copyFileSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const outDir = join(root, 'dist-electron')

mkdirSync(outDir, { recursive: true })

// 把 electron/assets 下的静态资源（窗口/托盘图标 + 背景预设视频）拷贝到产物目录，
// 让 ICON 路径在 dev（__dirname=dist-electron）与打包（files 含 dist-electron）下都可用。
//
// 为什么手写递归而不用 fs.cpSync：
// 本机（Windows + 安全软件）上，`cpSync(src, dest, { recursive: true })` 处理
// electron/assets 里约 185MB 的 bg-presets 时，node 进程会被**静默终止**
// （退出码 0xC0000409，无任何 stderr），导致 `npm run dist` 卡在「主进程构建」这一步；
// 同样的文件改成逐个 copyFileSync 则完全正常。故这里显式遍历，逐文件拷贝。
function copyDir(srcDir, destDir) {
  mkdirSync(destDir, { recursive: true })
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    const from = join(srcDir, entry.name)
    const to = join(destDir, entry.name)
    if (entry.isDirectory()) copyDir(from, to)
    else copyFileSync(from, to)
  }
}

copyDir(join(root, 'electron/assets'), join(outDir, 'assets'))

const common = {
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  // electron 与 node 内置模块由运行时提供，不可打包；
  // koffi 是带原生二进制的 FFI 依赖（prebuild 在 node_modules/@koromix），必须外置。
  external: ['electron', 'koffi'],
  sourcemap: true,
  logLevel: 'info',
}

await build({
  ...common,
  entryPoints: [join(root, 'electron/main.ts')],
  outfile: join(outDir, 'main.js'),
})

await build({
  ...common,
  entryPoints: [join(root, 'electron/preload.ts')],
  outfile: join(outDir, 'preload.cjs'),
})

// 标记整个目录为 CommonJS，避免残留 .js 被根 package.json 的 type:module 影响
writeFileSync(join(outDir, 'package.json'), JSON.stringify({ type: 'commonjs' }, null, 2) + '\n')

console.log('[build-electron] 完成 ->', outDir)
