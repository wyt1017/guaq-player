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
import { cpSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const outDir = join(root, 'dist-electron')

mkdirSync(outDir, { recursive: true })

// 把 electron/assets 下的静态资源（窗口/托盘图标等）拷贝到产物目录，
// 让 ICON 路径在 dev（__dirname=dist-electron）与打包（files 含 dist-electron）下都可用。
const assetsDir = join(root, 'electron/assets')
cpSync(assetsDir, join(outDir, 'assets'), { recursive: true, force: true })

const common = {
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  // electron 与 node 内置模块由运行时提供，不可打包
  external: ['electron'],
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
