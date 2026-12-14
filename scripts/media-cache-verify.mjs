// 本地音频协议白名单 + 缓存落盘 / 上限 / 统计 / 释放口径 + 下载出口 SSRF 复检自检
// （约 2 秒，零网络、零 Electron）。
//
//   node scripts/media-cache-verify.mjs     或    npm run cache:verify
//
// 为什么需要它：v1.14.0 的 P0-1 —— `electron/mediaProtocol.ts` 的本地音频白名单只认
// `.mp3`，而 `electron/audioCache.ts` 的无损档落盘用的是 `.flac`。两处口径不一致时
// **不会报任何错**：下载成功、文件完整，只是 `guaq-media://local` 一律 403，表现为
// 「第一次播放走标准档兜底正常，第二次命中无损缓存必失败」。
// 这类漂移每加一个音质档位就可能复发一次，所以把「落盘后缀 ⊆ 协议白名单」写成断言，
// 而不是等用户第二次播放时才发现。
//
// 实现方式同 update-verify / playback-race-verify：用项目自带的 esbuild 把真实的
// electron/mediaProtocol.ts + electron/audioCache.ts 打成临时 ESM 再 import，
// 只把 electron / 日志 / server/music 这些带副作用或带网络的依赖换成桩。
import { mkdir, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = process.cwd()
// 产物放项目内的 logs/：部分受限环境禁止写系统临时目录
const dir = path.join(root, 'logs', '.media-cache-verify')
const outfile = path.join(dir, 'media-protocol.mjs')
await mkdir(dir, { recursive: true })

// getAudioCacheDir() 是惰性求值（见 audioCache.ts 注释），桩里读全局量即可
globalThis.__guaqUserData = path.join(dir, 'userData')
// 桩里的 net.fetch 记录调用：断言「被拒的地址一次请求都没发」
globalThis.__guaqFetchCalls = []

const STUBS = {
  'stub:electron': `
    export const net = {
      fetch: async (url) => {
        globalThis.__guaqFetchCalls.push(String(url))
        throw new Error('verify 脚本不发网络请求')
      },
    }
    export const protocol = { registerSchemesAsPrivileged() {}, handle() {} }
    export const app = { getPath: () => globalThis.__guaqUserData }
  `,
  'stub:background': `
    export function bgFilenameAllowed() { return false }
    export function bgTypeInfo() { return null }
    export function getBackgroundsDir() { return '' }
  `,
  'stub:log': `export function dlog() {}`,
  // assertPublicTarget 必须用**真实实现**（server/music.ts），不能打「恒 true」的桩：
  // 下载出口的 SSRF 复检靠的就是它，桩掉等于把被测对象换成假货。
  // 该模块带 @meting/core 等重依赖，单独打一份包、运行时把函数挂到全局供桩转调（见下方第二份构建）。
  'stub:music': `
    export function isPreviewSize() { return false }
    export const assertPublicTarget = (raw) => globalThis.__guaqAssertPublic(raw)
  `,
}

// 只替换「带副作用 / 带网络 / 与本断言无关」的模块；两个被测模块用真实代码。
const ROUTES = [
  ['/electron/background', 'stub:background'],
  ['/electron/log', 'stub:log'],
  ['/server/music', 'stub:music'],
]

const stubPlugin = {
  name: 'stub',
  setup(b) {
    b.onResolve({ filter: /.*/ }, (args) => {
      const p = args.path.replace(/\\/g, '/')
      if (p === 'electron') return { path: 'stub:electron', namespace: 'stub' }
      if (args.namespace !== 'file' && args.namespace !== '') return null
      // onResolve 拿到的是 import 原文且不带扩展名，必须先按 resolveDir 拼绝对路径再比对
      const abs = path.resolve(args.resolveDir || root, p).replace(/\\/g, '/')
      for (const [frag, ns] of ROUTES) {
        if (abs.endsWith(frag)) return { path: ns, namespace: 'stub' }
      }
      return null
    })
    b.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
      const contents = STUBS[args.path]
      if (!contents) return { errors: [{ text: `missing stub: ${args.path}` }] }
      return { contents, loader: 'js' }
    })
  },
}

const built = await build({
  stdin: {
    contents: `export { localAudioAllowed } from './electron/mediaProtocol'
export {
  audioCachePath,
  getAudioCacheDir,
  downloadTo,
  isCacheAudioFile,
  getCacheUsage,
  releaseAudioCache,
  enforceCacheLimit,
  markInUse,
} from './electron/audioCache'`,
    resolveDir: root,
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  outfile,
  plugins: [stubPlugin],
  write: false,
  logLevel: 'silent',
})
const code = built.outputFiles[0].text
await writeFile(outfile, code)

// 同一份代码再落一份「上限 1KB」的副本，专供超限清理用例：
// 真实上限是 4GB，用真实文件撑爆它要往磁盘写 4GB，不可行；而清理逻辑是同一份代码。
// 替换必须命中，否则「超限」用例会变成空断言 —— 命中失败直接判失败，不静默跳过。
const LIMIT_DECL = 'var AUDIO_CACHE_LIMIT_BYTES = 4 * 1024 * 1024 * 1024;'
if (!code.includes(LIMIT_DECL)) {
  console.error(`未在产物里找到上限声明，无法构造超限用例：${LIMIT_DECL}`)
  process.exit(1)
}
const smallOutfile = path.join(dir, 'media-protocol-small-limit.mjs')
await writeFile(smallOutfile, code.replace(LIMIT_DECL, 'var AUDIO_CACHE_LIMIT_BYTES = 1024;'))

// 第二份构建：真实的 server/music.ts，只为拿 assertPublicTarget。
// 为什么不合进上面那份：它带 @meting/core 等重依赖，而 audioCache 只需要这一个纯函数；
// 分开打、运行时由桩转调，被测的仍是生产代码本身。
const musicOutfile = path.join(dir, 'music.mjs')
await build({
  stdin: {
    contents: `export { assertPublicTarget } from './server/music'`,
    resolveDir: root,
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  // @meting/core / aes-js 只提供 ESM，保持外置由 node 直接加载（与 resolve-fallback-verify 同）
  packages: 'external',
  outfile: musicOutfile,
  // 只桩 electron：这一份要的是真实 server/music，不能被 ROUTES 的规则替换掉
  plugins: [
    {
      name: 'stub-electron-only',
      setup(b) {
        b.onResolve({ filter: /^electron$/ }, () => ({ path: 'stub:electron', namespace: 'stub' }))
        b.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({
          contents: STUBS[args.path],
          loader: 'js',
        }))
      },
    },
  ],
  logLevel: 'silent',
})
globalThis.__guaqAssertPublic = (await import(pathToFileURL(musicOutfile).href)).assertPublicTarget

const {
  localAudioAllowed,
  audioCachePath,
  getAudioCacheDir,
  downloadTo,
  isCacheAudioFile,
  getCacheUsage,
  releaseAudioCache,
  markInUse,
} = await import(pathToFileURL(outfile).href)
// 上限 1KB 的同源副本（独立模块实例，inUseFile 状态互不干扰），只给超限清理用例用
const small = await import(pathToFileURL(smallOutfile).href)

const cacheDir = getAudioCacheDir()
let failed = 0
const checks = []

function check(label, cond, detail = '') {
  if (cond) {
    checks.push(`✓ ${label}`)
  } else {
    failed += 1
    checks.push(`✗ ${label}${detail ? ` — ${detail}` : ''}`)
  }
}

// ① 口径一致：任何档位（含非法值，audioCachePath 会回落标准档）落盘出来的文件，
//    协议都必须能读——这条是 P0-1 的核心回归。
for (const q of ['standard', 'high', 'lossless', 'unknown-tier', '']) {
  const file = audioCachePath(123456, 'netease', q)
  check(`落盘路径可被协议读取（quality=${q || '(空)'}）`, localAudioAllowed(file), file)
}

// ② 断言的对象本身：无损档确实写 .flac（否则上面那条会假通过）
check('无损档落盘后缀为 .flac', audioCachePath('midAbC', 'tencent', 'lossless').endsWith('.flac'))

// ③ 扩展名大小写不敏感（Windows 上改名/历史文件可能出现大写后缀）
check('扩展名大小写不敏感', localAudioAllowed(path.join(cacheDir, 'netease-1.FLAC')))

// ④ 非白名单后缀一律拒绝。`.part` 必须在内：它是下载中的临时文件，
//    被当成缓存读走就会播半首歌。
for (const ext of ['.wav', '.m4a', '.aac', '.ogg', '.mp4', '.part', '.flac.part', '.txt']) {
  check(`拒绝 ${ext}`, !localAudioAllowed(path.join(cacheDir, `netease-1${ext}`)))
}

// ⑤ 路径边界：目录穿越 / 前缀相似目录 / 缓存目录外 / 缓存目录本身
check('拒绝目录穿越', !localAudioAllowed(path.join(cacheDir, '..', '..', 'evil.mp3')))
check('拒绝前缀相似目录', !localAudioAllowed(`${cacheDir}-evil${path.sep}x.mp3`))
check('拒绝缓存目录外的绝对路径', !localAudioAllowed(path.join(root, 'package.json')))
check('拒绝缓存目录本身', !localAudioAllowed(cacheDir))

// ⑥ 下载出口的 SSRF 复检：downloadTo 必须在 net.fetch **之前**挡住非公网地址。
//    桩里的 net.fetch 会记录调用并抛错 —— 真发起了请求的话，reason 不会停在 missing，
//    调用次数也会 > 0，两处都会报红。
{
  const file = path.join(cacheDir, 'netease-1.mp3')
  const targets = [
    'https://169.254.169.254/latest/meta-data/', // 云元数据端点
    'http://127.0.0.1:8080/a.mp3',
    'http://localhost/a.mp3',
    'http://[::ffff:127.0.0.1]/a.mp3', // IPv4-mapped IPv6 形态（不能靠它绕过）
    'file:///C:/Windows/win.ini', // 非 http(s)
  ]
  for (const target of targets) {
    globalThis.__guaqFetchCalls.length = 0
    const r = await downloadTo(target, file, 0)
    check(
      `downloadTo 拒绝 ${target}`,
      r.ok === false && r.reason === 'missing' && globalThis.__guaqFetchCalls.length === 0,
      `ok=${r.ok} reason=${r.reason} fetchCalls=${globalThis.__guaqFetchCalls.length}`,
    )
  }
}

// ── 缓存上限 / 占用统计 / 释放 三处口径（v1.14.0 的 P1-3）──────────────
// 换一片干净的 userData，避免与上面的用例共用目录（getAudioCacheDir 是惰性求值）
globalThis.__guaqUserData = path.join(dir, 'userData-t4')
const t4Dir = path.join(globalThis.__guaqUserData, 'audio-cache')

async function resetT4Dir(files) {
  await rm(t4Dir, { recursive: true, force: true })
  await mkdir(t4Dir, { recursive: true })
  for (const [name, size, mtime] of files) {
    const f = path.join(t4Dir, name)
    await writeFile(f, Buffer.alloc(size, 1))
    if (mtime) await utimes(f, mtime, mtime)
  }
}

// ⑦ 口径：统计 / 清理 / 释放必须认得 audioCachePath 落盘出来的每一个后缀
for (const q of ['standard', 'high', 'lossless', 'unknown-tier', '']) {
  const name = path.basename(audioCachePath(123456, 'netease', q))
  check(`统计口径认得落盘文件（quality=${q || '(空)'}）`, isCacheAudioFile(name), name)
}
check('统计口径不认 .part', !isCacheAudioFile('netease-1.mp3.part'))
check('统计口径不认其它后缀', !isCacheAudioFile('netease-1.wav'))

// ⑧ 占用统计：.mp3 + .flac 计入，.part 与无关文件不计
await resetT4Dir([
  ['a.mp3', 100],
  ['b.flac', 200],
  ['c.mp3.part', 300],
  ['d.txt', 400],
])
{
  const u = await getCacheUsage()
  check(
    'getCacheUsage 计入 .mp3 + .flac、不计 .part',
    u.count === 2 && u.bytes === 300,
    `count=${u.count} bytes=${u.bytes}`,
  )
}

// ⑨ 超限清理（上限 1KB 副本）：最旧优先、在播跳过、.part 不参与
{
  const t0 = new Date('2026-01-01T00:00:00Z')
  const t1 = new Date('2026-01-02T00:00:00Z')
  const t2 = new Date('2026-01-03T00:00:00Z')
  await resetT4Dir([
    ['old.flac', 600, t0],
    ['keep.flac', 600, t1],
    ['new.mp3', 600, t2],
    ['x.mp3.part', 600, t0],
  ])
  small.markInUse(path.join(t4Dir, 'keep.flac'))
  await small.enforceCacheLimit()
  const left = await readdir(t4Dir)
  check('超限清理删掉最旧的 .flac', !left.includes('old.flac'), left.join(','))
  check('超限清理继续删到回到上限以下', !left.includes('new.mp3'), left.join(','))
  check('在播的 .flac 被跳过', left.includes('keep.flac'), left.join(','))
  check('.part 不计入也不被清理', left.includes('x.mp3.part'), left.join(','))
}

// ⑩ 释放缓存：音频与 .part 一并回收，在播曲与无关文件保留
{
  await resetT4Dir([
    ['a.mp3', 100],
    ['b.flac', 200],
    ['c.mp3.part', 300],
    ['d.txt', 400],
    ['e.flac', 500],
  ])
  markInUse(path.join(t4Dir, 'e.flac'))
  const r = await releaseAudioCache()
  const left = await readdir(t4Dir)
  check(
    'releaseAudioCache 回收 .mp3 + .flac + .part',
    r.count === 3 &&
      r.bytes === 600 &&
      !left.includes('a.mp3') &&
      !left.includes('b.flac') &&
      !left.includes('c.mp3.part'),
    `count=${r.count} bytes=${r.bytes} left=${left.join(',')}`,
  )
  check(
    'releaseAudioCache 保留在播 .flac 与无关文件',
    left.includes('e.flac') && left.includes('d.txt'),
    left.join(','),
  )
}

await rm(globalThis.__guaqUserData, { recursive: true, force: true })

console.log(checks.join('\n'))
console.log(failed ? `\n${failed} 项未通过` : `\n全部通过（${checks.length} 项）`)
process.exit(failed ? 1 : 0)
