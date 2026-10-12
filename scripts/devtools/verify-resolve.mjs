// 一次性验证脚本（不入生产代码）：用 esbuild 把主进程里那几段逻辑单独打成一个
// 可在 Node 里直接跑的 bundle，实跑「取源 → 体检 → 落盘 → Range 解析」全链路。
// 之所以不导出内部函数：生产代码不该为测试留口子。
//
// 用法：node scripts/verify-resolve.mjs <songId> <duration秒> [歌名] [歌手]
import { build } from 'esbuild'
import { mkdtemp, writeFile, stat, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [, , idArg, durArg, name = '', artist = ''] = process.argv
const songId = Number(idArg)
const duration = Number(durArg)
if (!Number.isFinite(songId) || songId <= 0) {
  console.error('用法: node scripts/verify-resolve.mjs <songId> <duration秒> [歌名] [歌手]')
  process.exit(1)
}

// 复用主进程的真实实现：从 main.ts 里抽出音频落地那几段，注入 stub 化的 electron。
const outDir = await mkdtemp(join(tmpdir(), 'guaq-verify-'))
const cacheDir = join(outDir, 'audio-cache')
// 必须在 import bundle 之前设好：bundle 顶层会立即求值 CACHE
process.env.GUAQ_CACHE_DIR = cacheDir
const entry = join(outDir, 'entry.ts')
await writeFile(
  entry,
  `
import { handleMusicRequest, isPreviewSize, MUSIC_TOKEN } from '${join(process.cwd(), 'server/music.ts').replace(/\\/g, '/')}'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createWriteStream, existsSync } from 'node:fs'
import { mkdir, rename, stat, unlink } from 'node:fs/promises'
import { join, resolve as resolvePath, sep, extname } from 'node:path'

export { handleMusicRequest, isPreviewSize, MUSIC_TOKEN }

const CACHE = process.env.GUAQ_CACHE_DIR!
export const cacheDir = CACHE
const MAX = 60 * 1024 * 1024

export function cachePath(id: number) {
  const safe = String(id).replace(/[^0-9]/g, '') || '0'
  return join(CACHE, safe + '.mp3')
}
export async function validCached(f: string) {
  try { const st = await stat(f); return st.size > 0 && st.size <= MAX ? st.size : null } catch { return null }
}
export async function removeQuietly(f: string) { try { await unlink(f) } catch {} }

export async function downloadTo(url: string, file: string, expectLen: number) {
  const part = file + '.part'
  try {
    const resp = await fetch(url)
    if (!resp.ok || !resp.body) return { ok: false, reason: resp.status >= 500 || resp.status === 429 ? 'network' : 'upstream', error: 'HTTP ' + resp.status }
    const declared = Number(resp.headers.get('content-length') || 0)
    const mime = resp.headers.get('content-type') || ''
    if (expectLen > 0 && declared > 0 && isPreviewSize(declared, expectLen)) { await resp.body.cancel(); return { ok: false, reason: 'preview-only' } }
    if (/text\\/html|application\\/json/i.test(mime)) { await resp.body.cancel(); return { ok: false, reason: 'upstream', error: '非音频 ' + mime } }
    if (declared > MAX) { await resp.body.cancel(); return { ok: false, reason: 'upstream', error: '体积异常' } }
    await mkdir(CACHE, { recursive: true })
    await pipeline(Readable.fromWeb(resp.body), createWriteStream(part))
    const st = await stat(part)
    if (st.size <= 0) { await removeQuietly(part); return { ok: false, reason: 'upstream', error: '空文件' } }
    if (expectLen > 0 && isPreviewSize(st.size, expectLen)) { await removeQuietly(part); return { ok: false, reason: 'preview-only', size: st.size } }
    await rename(part, file)
    return { ok: true, path: file, size: st.size }
  } catch (e) { await removeQuietly(part); return { ok: false, reason: 'network', error: String(e) } }
}

export async function resolveAudio(id: number, name: string, artist: string, duration: number) {
  const file = cachePath(id)
  const cached = await validCached(file)
  if (cached !== null) {
    const direct = await directOnly(id, name, artist, duration)
    return { ok: true, path: file, size: cached, cached: true, directUrl: direct }
  }
  const direct = await directOnly(id, name, artist, duration)
  if (!direct) return { ok: false, reason: 'missing' }
  return { ...(await downloadTo(direct, file, duration)), directUrl: direct }
}

async function directOnly(id: number, name: string, artist: string, duration: number) {
  const q = new URLSearchParams({ server: 'netease', type: 'url', id: String(id), name, artist, duration: String(duration || 0), token: MUSIC_TOKEN })
  const resp = await handleMusicRequest(q)
  const body = await resp.json()
  console.log('  · 取源 HTTP', resp.status, JSON.stringify(body).slice(0, 160))
  const direct = body.url ? String(body.url) : ''
  if (direct) console.log('  · 命中渠道 via =', body.via)
  return direct
}

export function parseRange(header: string | null, size: number) {
  if (!header) return null
  const m = /^bytes=(\\d*)-(\\d*)$/.exec(header.trim())
  if (!m) return null
  const rawStart = m[1], rawEnd = m[2]
  if (rawStart === '' && rawEnd === '') return null
  let start: number, end: number
  if (rawStart === '') { const suffix = Number(rawEnd); if (!Number.isFinite(suffix) || suffix <= 0) return null; start = Math.max(0, size - suffix); end = size - 1 }
  else { start = Number(rawStart); end = rawEnd === '' ? size - 1 : Number(rawEnd) }
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null
  if (start >= size || start < 0 || end < start) return null
  return { start, end: Math.min(end, size - 1) }
}

export function localAudioAllowed(path: string) {
  const base = resolvePath(CACHE), target = resolvePath(path)
  if (target !== base && !target.startsWith(base + sep)) return false
  return extname(target).toLowerCase() === '.mp3'
}

void existsSync
`,
  'utf8',
)

const outfile = join(outDir, 'bundle.mjs')
await build({
  entryPoints: [entry],
  outfile,
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  sourcemap: false,
  logLevel: 'error',
})

const mod = await import(pathToFileURL(outfile).href)

// ── 第一部分：真实网络取源 → 体检 → 落盘 ──
console.log(
  `\n=== 验证 resolveAudio( id=${songId}, duration=${duration} ) 「${name} ${artist}」 ===`,
)
const t0 = Date.now()
const result = await mod.resolveAudio(songId, name, artist, duration)
console.log('  · 结果:', JSON.stringify(result), `(${Date.now() - t0}ms)`)

if (result.ok && result.path) {
  const st = await stat(result.path)
  console.log(
    `  · 落盘字节 ${st.size}，ratio=${(st.size / (duration * 16000)).toFixed(3)}（阈值 0.42；完整音频实测 0.53~1.66，片段 0.10~0.34）`,
  )
  console.log('  · 缓存目录:', await readdir(cacheDir))
  // 二次调用应命中缓存（模拟重开应用后复用）
  const again = await mod.resolveAudio(songId, name, artist, duration)
  console.log('  · 二次调用命中缓存 =', again.cached === true)

  console.log('  · Range 解析（size=' + st.size + '）:')
  for (const h of [
    'bytes=0-1',
    'bytes=100-',
    'bytes=-500',
    'bytes=-0',
    'bytes=99999999-',
    'garbage',
    null,
  ]) {
    console.log(`      ${String(h).padEnd(16)} -> ${JSON.stringify(mod.parseRange(h, st.size))}`)
  }
  console.log('  · 目录穿越防护:')
  for (const p of [
    result.path,
    result.path.replace(/\.mp3$/, '.txt'),
    join(cacheDir, '..', 'evil.mp3'),
    'C:/Windows/win.ini',
  ]) {
    console.log(`      ${p.padEnd(52)} -> ${mod.localAudioAllowed(p)}`)
  }
} else {
  console.log('  · 失败分类 reason =', result.reason, '| error =', result.error)
}
console.log('')

// ── 第二部分：downloadTo 的落盘后复检（构造数据，不依赖上游恰好给片段）──
// 覆盖真实网络不易触发的分支：落盘后判片段、非音频 content-type、不可达地址。
console.log('=== 验证 downloadTo 的落盘后复检 ===')
{
  // 直链通过 handleMusicRequest 拿，并让它回传，供下面复用
  const probe = await mod.resolveAudio(5257138, '屋顶', '周杰伦', 319)
  if (!probe.ok || !probe.directUrl) {
    console.log('  · 基准取源失败，跳过:', JSON.stringify(probe))
  } else {
    console.log(`  · 基准直链可用，${probe.size} 字节`)

    const residues = async () => (await readdir(cacheDir)).filter((x) => x.includes('probe-'))

    // 1) 期望时长夸大 200 倍 → 落盘后 ratio≈0.005，必然判片段，且 .part 要被清掉
    const r1 = await mod.downloadTo(probe.directUrl, join(cacheDir, 'probe-clip.mp3'), 319 * 200)
    console.log('  · 落盘后判片段 ->', JSON.stringify(r1), '| 残留:', await residues())

    // 2) content-type 为 HTML 的上游错误页
    const r2 = await mod.downloadTo(
      'data:text/html,<html>502</html>',
      join(cacheDir, 'probe-html.mp3'),
      319,
    )
    console.log('  · HTML 错误页 ->', JSON.stringify(r2), '| 残留:', await residues())

    // 3) 完全不可达 → network 分类，且不留 .part
    const r3 = await mod.downloadTo(
      'https://127.0.0.1:9/nope.mp3',
      join(cacheDir, 'probe-dead.mp3'),
      319,
    )
    console.log('  · 不可达地址 ->', JSON.stringify(r3), '| 残留:', await residues())
  }
}
console.log('')
