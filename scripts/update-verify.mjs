// 版本清单判定自检（约 1 秒，零网络、零 Electron）。
//
//   node scripts/update-verify.mjs     或    npm run update:verify
//
// 为什么需要它：这套逻辑有三类失效**都不会报错**，只会悄悄出错：
//   · 版本比较写成字符串比较 → `'1.9.0' > '1.10.0'`，新版本永远推不出去，
//     用户停在老版本上还以为是「没有更新」；
//   · 清单校验放松（放过 http / 空 url）→ shell.openExternal 拿到脏地址，
//     轻则打不开，重则打开本地文件；
//   · 缺字段时「能用多少用多少」→ 界面拼出一个点了没反应的下载按钮。
// 所以用断言把每条约束量化，而不是等发版那天才发现没人收到提示。
//
// 实现方式同 stats-verify：用项目自带的 esbuild 把 electron/version.ts 打成
// 临时 ESM 再 import，直接跑真实代码路径（不复制逻辑，避免测的和跑的不是同一份）。
import assert from 'node:assert/strict'
import { mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = process.cwd()
// 产物放项目内的 logs/：部分受限环境禁止写系统临时目录
const dir = path.join(root, 'logs', '.update-verify')
const outfile = path.join(dir, 'version.mjs')
await mkdir(dir, { recursive: true })

await build({
  entryPoints: [path.join(root, 'electron/version.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  outfile,
  logLevel: 'silent',
})

const { compareVersion, parseVersion, safeHttpsUrl, normalizeManifest } = await import(
  pathToFileURL(outfile).href
)

let pass = 0
const failures = []

function check(name, fn) {
  try {
    fn()
    pass++
  } catch (e) {
    failures.push(`${name}: ${e.message}`)
  }
}

console.log('GUAQ 版本清单判定自检')
console.log('='.repeat(70))

// ── 1) 版本号解析 ──
console.log('\n1) 版本号解析')
check('1.13.0 合法', () => assert.deepEqual(parseVersion('1.13.0'), [1, 13, 0]))
check('v1.13.0 容忍 v 前缀', () => assert.deepEqual(parseVersion('v1.13.0'), [1, 13, 0]))
check('1.13 合法（两段）', () => assert.deepEqual(parseVersion('1.13'), [1, 13]))
check('1.2.3.4 合法（四段）', () => assert.ok(parseVersion('1.2.3.4')))
check('1.2.3.4.5 超四段拒绝', () => assert.equal(parseVersion('1.2.3.4.5'), null))
check('非数字拒绝', () => assert.equal(parseVersion('1.13.x'), null))
check('空串拒绝', () => assert.equal(parseVersion(''), null))
check('非字符串拒绝', () => assert.equal(parseVersion(113), null))
check('首尾空格容忍', () => assert.deepEqual(parseVersion(' 1.13.0 '), [1, 13, 0]))

// ── 2) 版本比较（这次功能能不能推出去，全靠它）──
console.log('2) 版本比较')
check('1.9.0 < 1.10.0（字符串比较会判反）', () =>
  assert.equal(compareVersion('1.9.0', '1.10.0'), -1),
)
check('1.10.0 > 1.9.0', () => assert.equal(compareVersion('1.10.0', '1.9.0'), 1))
check('相同版本为 0', () => assert.equal(compareVersion('1.13.0', '1.13.0'), 0))
check('1.13 与 1.13.0 等价（缺段补 0）', () => assert.equal(compareVersion('1.13', '1.13.0'), 0))
check('补丁位递增', () => assert.equal(compareVersion('1.13.1', '1.13.0'), 1))
check('真实场景：1.13.0 比当前 1.12.2 新', () =>
  assert.equal(compareVersion('1.13.0', '1.12.2'), 1),
)
check('真实场景：1.12.10 比 1.12.9 新', () => assert.equal(compareVersion('1.12.10', '1.12.9'), 1))
check('非法输入按「相等」处理（不误报更新）', () => assert.equal(compareVersion('abc', '1.0.0'), 0))

// ── 3) 地址白名单（openExternal 前最后一道防线）──
console.log('3) 地址白名单')
check('https 放行', () =>
  assert.ok(safeHttpsUrl('https://github.com/a/b.exe').startsWith('https://')),
)
check('http 拒绝', () => assert.equal(safeHttpsUrl('http://example.com/x.exe'), ''))
check('file: 拒绝', () => assert.equal(safeHttpsUrl('file:///C:/Windows/system32/calc.exe'), ''))
check('javascript: 拒绝', () => assert.equal(safeHttpsUrl('javascript:alert(1)'), ''))
check('相对路径拒绝', () => assert.equal(safeHttpsUrl('/GUAQ-1.13.0.exe'), ''))
check('非字符串拒绝', () => assert.equal(safeHttpsUrl(null), ''))

// ── 4) 清单校验 ──
console.log('4) 清单校验')
const good = {
  version: '1.13.0',
  notes: '第一行\n第二行',
  url: 'https://github.com/wyt1017/guaq-player/releases/download/v1.13.0/GUAQ-1.13.0.exe',
  mirror: '',
  publishedAt: '2026-11-30T10:00:00+08:00',
  force: false,
}
check('完整清单通过', () => {
  const m = normalizeManifest(good)
  assert.ok(m)
  assert.equal(m.version, '1.13.0')
  assert.equal(m.notes.split('\n').length, 2)
  assert.equal(m.force, false)
})
check('缺 version 整份拒绝', () =>
  assert.equal(normalizeManifest({ ...good, version: undefined }), null),
)
check('version 非法整份拒绝', () =>
  assert.equal(normalizeManifest({ ...good, version: 'latest' }), null),
)
check('url 为 http 整份拒绝', () =>
  assert.equal(normalizeManifest({ ...good, url: 'http://x/y.exe' }), null),
)
check('url 缺失整份拒绝', () => assert.equal(normalizeManifest({ ...good, url: '' }), null))
check('数组不是对象，拒绝', () => assert.equal(normalizeManifest([]), null))
check('null 拒绝', () => assert.equal(normalizeManifest(null), null))
check('force 只认布尔 true（字符串 "true" 不算）', () => {
  assert.equal(normalizeManifest({ ...good, force: 'true' }).force, false)
  assert.equal(normalizeManifest({ ...good, force: true }).force, true)
})
check('mirror 非法降级为空串（不影响主地址）', () => {
  assert.equal(normalizeManifest({ ...good, mirror: 'http://x/y.exe' }).mirror, '')
})
check('notes 超长截断到 800', () => {
  assert.equal(normalizeManifest({ ...good, notes: 'x'.repeat(5000) }).notes.length, 800)
})
check('notes 缺失降级为空串', () =>
  assert.equal(normalizeManifest({ ...good, notes: undefined }).notes, ''),
)

// ── 5) 可选：校验线上那份清单 ──
// 默认不跑（自检必须是零网络的）；部署完想确认「线上那份能不能被客户端接受」，
// 加 --remote：npm run update:verify -- --remote
if (process.argv.includes('--remote')) {
  const url = 'https://guaqplayer.traesite.cn/version.json'
  console.log(`5) 线上清单（${url}）`)
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(10000) })
    check(`线上返回 200（实际 ${res.status}）`, () => assert.equal(res.status, 200))
    const raw = await res.json()
    const m = normalizeManifest(raw)
    check('线上清单通过校验', () => assert.ok(m))
    if (m) {
      console.log(
        `  · 版本 ${m.version}｜强制 ${m.force ? '是' : '否'}｜说明 ${m.notes.split('\n').length} 行`,
      )
      console.log(`  · 下载 ${m.url}`)
    }
  } catch (e) {
    check(`线上清单可读（${e.message}）`, () => assert.fail('拉取或解析失败'))
  }
}

// ── 6) 收尾 ──
await rm(dir, { recursive: true, force: true })

console.log('\n' + '-'.repeat(70))
if (failures.length) {
  console.log(`✗ 失败 ${failures.length} 项（通过 ${pass} 项）`)
  for (const f of failures) console.log('  · ' + f)
  process.exit(1)
}
console.log(`✓ 全部通过（${pass} 项）`)
