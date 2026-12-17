// 高品质就绪事件验证：零网络、零 Electron，直接把 audioResolve 的 IPC 处理函数
// 搬到 Node 里跑。重点是「事件该不该发」而不是音频内容：
//   1. 高品质档标准先到 → 返回 degraded，并在目标档落盘后发一条 audio:hq-ready；
//   2. 标准档请求 → 不产生任何热切事件（它本来就是最终音质）；
//   3. 窗口已销毁 → 不 send（send 到销毁的 WebContents 会抛）；
//   4. 目标档失败 → 不发热切事件，播放保持标准档。
//
// 用法：node scripts/hq-ready-event-verify.mjs
import { build } from 'esbuild'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const MOCKS = {
  electron: `
    export const ipcMain = {
      handle(channel, fn) { globalThis.__handlers[channel] = fn },
    }
  `,
  music: `
    export const MUSIC_TOKEN = 'test-token'
    // 主进程落盘前会对直链做「解析后地址」复检（SSRF）；脚本用示例域名，
    // 这里按公网放行，避免真去查 DNS。
    export async function assertPublicTarget() { return true }
    export async function handleMusicRequest(q) {
      const quality = q.get('quality')
      if (quality === 'high' || quality === 'lossless') {
        // 目标档故意慢 80ms：让标准档稳定先到，走 degraded 分支
        await new Promise((r) => setTimeout(r, 80))
        if (globalThis.__targetFails) {
          return { status: 200, json: async () => ({ reason: 'missing' }) }
        }
        return { status: 200, json: async () => ({ url: 'https://hi.example/x.mp3', via: 'gdstudio' }) }
      }
      return { status: 200, json: async () => ({ url: 'https://std.example/x.mp3', via: 'netease-meting' }) }
    }
  `,
  cache: `
    export function audioCachePath(id, source = 'netease', quality = 'standard') {
      return '/cache/' + source + '-' + id + '-' + quality + '.mp3'
    }
    export async function validCached() { return null }
    export async function touchCacheFile() {}
    export async function clearStalePart() {}
    export function markInUse() {}
    export async function downloadTo(url, file) {
      return { ok: true, path: file, size: 1, via: url }
    }
    export async function getCacheUsage() { return { bytes: 0, count: 0 } }
    export async function releaseAudioCache() { return { bytes: 0, count: 0 } }
  `,
  log: `
    export function dlog() {}
  `,
}

const mockPlugin = {
  name: 'hq-event-mocks',
  setup(b) {
    b.onResolve({ filter: /.*/ }, (args) => {
      if (args.path === 'electron') return { path: 'electron', namespace: 'mock' }
      const p = args.path.replace(/\\/g, '/')
      const base = p.split('/').pop().replace(/\.ts$/, '')
      if (p.includes('server/music') || base === 'music')
        return { path: 'music', namespace: 'mock' }
      if (base === 'audioCache') return { path: 'cache', namespace: 'mock' }
      if (base === 'log') return { path: 'log', namespace: 'mock' }
      return null
    })
    b.onLoad({ filter: /.*/, namespace: 'mock' }, (args) => {
      const contents = MOCKS[args.path]
      if (!contents) throw new Error(`未定义的 mock: ${args.path}`)
      return { contents, loader: 'js' }
    })
  },
}

const outDir = join(process.cwd(), 'logs', '.hq-ready-verify')
mkdirSync(outDir, { recursive: true })
const outfile = join(outDir, 'audioResolve.mjs')
await build({
  entryPoints: ['electron/audioResolve.ts'],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node18',
  plugins: [mockPlugin],
  logLevel: 'silent',
  outfile,
})

globalThis.__handlers = {}
const mod = await import(pathToFileURL(outfile).href)
mod.registerAudioResolveIpc()

const handler = globalThis.__handlers['audio:resolve']
if (!handler) {
  console.error('✗ 未注册 audio:resolve')
  process.exit(1)
}

let failed = 0
function check(name, cond, detail = '') {
  if (cond) {
    console.log(`  ✓ ${name}${detail ? `  ${detail}` : ''}`)
    return
  }
  failed++
  console.log(`  ✗ ${name}  ${detail}`)
}

const baseArgs = {
  id: 1000,
  name: 'S0',
  artist: 'A0',
  duration: 180,
  source: 'netease',
}

function makeSender(destroyed = false) {
  const events = []
  return {
    events,
    sender: {
      isDestroyed: () => destroyed,
      send: (channel, payload) => events.push({ channel, payload }),
    },
  }
}

async function request(args, sender, waitMs = 180) {
  const result = await handler({ sender }, args)
  if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs))
  return result
}

console.log('\n专项用例：audio:hq-ready 发送条件')
{
  const { events, sender } = makeSender()
  const result = await request({ ...baseArgs, quality: 'high' }, sender)
  check('高品质档标准先到返回 degraded', result.ok === true && result.degraded === true)
  check('只发一条热切事件', events.length === 1, `events=${events.length}`)
  const p = events[0]?.payload
  check(
    '事件身份/质量/路径正确',
    events[0]?.channel === 'audio:hq-ready' &&
      p?.id === '1000' &&
      p?.source === 'netease' &&
      p?.quality === 'high' &&
      String(p?.path).includes('1000-high'),
    JSON.stringify(p),
  )
}
{
  const { events, sender } = makeSender()
  const result = await request({ ...baseArgs, quality: 'standard' }, sender)
  check('标准档不返回 degraded', result.degraded !== true)
  check('标准档不发热切事件', events.length === 0, `events=${events.length}`)
}
{
  const { events, sender } = makeSender(true)
  const result = await request({ ...baseArgs, quality: 'lossless' }, sender)
  check('窗口销毁时仍可返回标准档', result.ok === true && result.degraded === true)
  check('窗口销毁时不发送', events.length === 0, `events=${events.length}`)
}
{
  globalThis.__targetFails = true
  const { events, sender } = makeSender()
  const result = await request({ ...baseArgs, quality: 'high' }, sender)
  check('目标档失败仍返回标准档', result.ok === true && result.degraded === true)
  check('目标档失败不发热切事件', events.length === 0, `events=${events.length}`)
}

if (failed === 0) console.log('\n✓ 高品质就绪事件发送条件全部通过')
process.exit(failed === 0 ? 0 : 1)
