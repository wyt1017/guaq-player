// 诊断脚本（开发版入口，npm run diagnose）：
// 真正的流程在 diagnose-standalone.mjs（与发给用户的 zip 内 diagnose.mjs 同一份源码，
// 避免两份逻辑漂移）。本入口只负责用 esbuild 把它连同 server/music.ts 及其依赖
// 打成 Node 可跑的 bundle，落临时目录后 import 运行，用完即清理。
//
// 用法：
//   npm run diagnose                                        # 默认 3 轮，测试歌「屋顶 周杰伦」
//   npm run diagnose -- --rounds 5                          # 自定义轮数
//   npm run diagnose -- --song "晴天|周杰伦|269"            # 自定义测试歌
import { build } from 'esbuild'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

// 临时目录放在项目 logs/ 下而不是系统 tmpdir：受限环境里 esbuild 的子进程写
// %TEMP% 会 "Access is denied"（fx-verify.mjs 踩过同一个坑），项目内目录稳定可写。
const outDir = await mkdtemp(join(process.cwd(), 'logs', 'guaq-diag-'))
const bundlePath = join(outDir, 'bundle.mjs')
try {
  await build({
    entryPoints: [join(process.cwd(), 'scripts/diagnose-standalone.mjs')],
    outfile: bundlePath,
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'esm',
    logLevel: 'error',
  })
  // bundle 顶层 await main() 会随 import 求值执行，参数经 process.argv 原样透传
  await import(pathToFileURL(bundlePath).href)
} finally {
  await rm(outDir, { recursive: true, force: true })
}
