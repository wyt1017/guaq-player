#!/usr/bin/env node
/**
 * 发版助手：生成静态站点用的 version.json。
 *
 *   npm run release:version -- --note "修复切歌偶发无声" --note "新增音效预设"
 *   npm run release:version -- --note "..." --mirror "https://..." --force
 *   npm run release:version -- --note "..." --print      # 只打印，不落盘
 *
 * 换分发渠道（例如从 GitHub Releases 换成腾讯云 COS）时配一次环境变量即可：
 *   set GUAQ_DOWNLOAD_BASE=https://xxx.cos.ap-shanghai.myqcloud.com
 * 之后每版自动拼成 `${GUAQ_DOWNLOAD_BASE}/GUAQ-<version>.exe`；
 * 单次临时指定用 `--url "https://..."`。
 *
 * 为什么要有这个脚本而不是手改 JSON：
 *   1. 版本号必须与 package.json 一致 —— 手抄错一位，客户端就会「一直提示更新但装上去还是老的」；
 *   2. 下载地址是按 tag + artifactName 拼出来的，规则写死在代码里比记在脑子里可靠；
 *   3. notes 里的换行必须是真的 \n 转义，手写容易变成字面换行，JSON 直接失效。
 *
 * 产物写在 deploy/site/public/version.json —— 它同时是**部署源目录**：
 * 静态部署工具要求 <source-dir>/public/ 下必须有 index.html，所以站点根是
 * deploy/site/public/，而不是项目根的 public/（后者是 Vite 的，会被打进 asar）。
 * 发完版直接重新部署 deploy/site 即可，页面与清单一起更新，链接不变。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const OUT_DIR = join(ROOT, 'deploy', 'site', 'public')
const OUT_FILE = join(OUT_DIR, 'version.json')

const argv = process.argv.slice(2)
const flag = (name) => argv.includes(`--${name}`)
const values = (name) =>
  argv.flatMap((a, i) => (a === `--${name}` && argv[i + 1] ? [argv[i + 1]] : []))
const value = (name) => values(name)[0] ?? ''

/** 从 git remote 推断 owner/repo；推断不出来就用已知地址兜底 */
function repoSlug() {
  try {
    const url = execFileSync('git', ['remote', 'get-url', 'origin'], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    const m = /github\.com[:/]([^/\s]+)\/([^/\s.]+)/.exec(url)
    if (m) return `${m[1]}/${m[2]}`
  } catch {
    /* 没有 remote（比如解压分发）时走兜底 */
  }
  return 'wyt1017/guaq-player'
}

const pkgPath = join(ROOT, 'package.json')
const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
const version = String(pkg.version ?? '').trim()

if (!/^\d+(\.\d+){1,3}$/.test(version)) {
  console.error(`✗ package.json 的 version 不合法：「${version}」`)
  process.exit(1)
}

/** 更新说明：支持多次 --note，也支持单个 --notes 里用 | 分隔 */
let lines = values('note')
if (!lines.length && value('notes')) lines = value('notes').split('|')
lines = lines.map((s) => s.trim()).filter(Boolean)

if (!lines.length) {
  console.error('✗ 缺少更新说明。示例：')
  console.error('    npm run release:version -- --note "修复切歌偶发无声" --note "新增音效预设"')
  process.exit(1)
}

const repo = repoSlug()
const tag = `v${version}`
const asset = `${pkg.productName ?? 'GUAQ'}-${version}.exe`

/**
 * 下载地址的三个来源，优先级从高到低：
 *   1. `--url "https://..."`      单次指定，最直接
 *   2. 环境变量 `GUAQ_DOWNLOAD_BASE`  换分发渠道后只配一次，以后每版自动拼
 *   3. GitHub Releases 默认拼法      兜底
 *
 * 为什么要 2：GitHub 在国内经常连不上（本机实测直连 100% 超时），
 * 而安装包改放腾讯云 COS 之后，每版都要手拼一遍对象地址太容易错。
 * 配好 `set GUAQ_DOWNLOAD_BASE=https://xxx.cos.ap-shanghai.myqcloud.com` 即可。
 */
const baseFromEnv = (process.env.GUAQ_DOWNLOAD_BASE ?? '').trim().replace(/\/+$/, '')
const url =
  value('url') ||
  (baseFromEnv
    ? `${baseFromEnv}/${asset}`
    : `https://github.com/${repo}/releases/download/${tag}/${asset}`)
const mirror = value('mirror')

const manifest = {
  version,
  notes: lines.join('\n'),
  url,
  mirror,
  publishedAt: new Date().toISOString(),
  force: flag('force'),
}

const text = JSON.stringify(manifest, null, 2) + '\n'

console.log('GUAQ 发版助手')
console.log('='.repeat(66))
console.log(`版本    : ${version}`)
console.log(`下载地址: ${url}`)
console.log(`强制更新: ${manifest.force ? '是' : '否'}`)
console.log(`说明    : ${lines.length} 行`)

// 安装包是否已产出：这只是提醒，不阻断 —— 上传 Release 本来就在下一步
const exePath = join(ROOT, 'release', asset)
const exeReady = existsSync(exePath)
if (exeReady) {
  const mb = (statSync(exePath).size / 1048576).toFixed(1)
  console.log(`安装包  : release/${asset}（${mb} MB）`)
}

if (flag('print')) {
  console.log('\n' + text)
  process.exit(0)
}

mkdirSync(OUT_DIR, { recursive: true })
writeFileSync(OUT_FILE, text, 'utf8')

console.log(`\n✓ 已写出 deploy/site/public/version.json`)
console.log('\n接下来的步骤：')
if (!exeReady) console.log(`  0) npm run dist        # 还没看到 release/${asset}`)
if (baseFromEnv) {
  // 走对象存储：没有 tag、没有 Release，只有"传文件 + 改清单"
  console.log(`  1) 把 release/${asset} 上传到 ${baseFromEnv}/（保持文件名不变）`)
  console.log('  2) 无痕窗口打开上面的 url，确认能下载（不是 403/404）')
  console.log('  3) 重新部署 deploy/site（链接不变，页面与清单一起更新）')
  console.log('  4) 打开应用，3 秒后应出现更新横幅')
} else {
  console.log(`  1) git tag ${tag} && git push origin ${tag}`)
  console.log(
    `  2) gh release create ${tag} "release/${asset}" --title "GUAQ ${version}" --notes "${lines[0]}"`,
  )
  console.log('  3) 重新部署 deploy/site（链接不变，页面与清单一起更新）')
  console.log('  4) 打开应用，3 秒后应出现更新横幅')
}
