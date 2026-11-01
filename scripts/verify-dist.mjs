// 校验打包产物：安装包存在 + asar 内渲染层 CSS 含本轮修复标记。
import { existsSync, statSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import asar from '@electron/asar'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const outDir = process.argv[2] ?? 'release-r7'
const abs = resolve(root, outDir)
const pkg = JSON.parse(await import('node:fs').then((m) => m.readFileSync(join(root, 'package.json'), 'utf8')))
const installer = join(abs, `GUAQ-${pkg.version}.exe`)

console.log('产物目录:', abs)
console.log('安装包:', installer, existsSync(installer) ? `✔ ${(statSync(installer).size / 1048576).toFixed(1)} MB` : '✘ 缺失')

const asarPath = join(abs, 'win-unpacked/resources/app.asar')
if (!existsSync(asarPath)) {
  console.log('✘ app.asar 缺失:', asarPath)
  process.exit(1)
}
console.log('app.asar:', `✔ ${(statSync(asarPath).size / 1048576).toFixed(1)} MB`)

const entries = asar.listPackage(asarPath)
const cssFiles = entries.filter((f) => /dist[\\/]assets[\\/][^\\/]+\.css$/.test(f))
console.log('CSS 文件:', cssFiles)

let okScrim = false
let okParticle = false
for (const f of cssFiles) {
  const text = asar.extractFile(asarPath, f.replace(/^[\\/]/, '')).toString('utf8')
  okScrim = okScrim || text.includes('--bg-scrim-min')
  okParticle = okParticle || text.includes("data-view='particle'") || text.includes('data-view="particle"') || text.includes('data-view=particle')
  console.log(`  ${f}  长度=${text.length}`)
}
console.log('含 --bg-scrim-min        :', okScrim ? '✔' : '✘')
console.log('含 data-view=particle    :', okParticle ? '✔' : '✘')
process.exit(okScrim && okParticle && existsSync(installer) ? 0 : 1)
