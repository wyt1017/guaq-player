// 诊断脚本·独立版（随 GUAQ播放诊断工具.zip 发给最终用户）：
// 静态 import server/music.ts，由 esbuild 预打成单文件 diagnose.mjs——运行时
// 不需要本项目源码 / node_modules，只要一个 Node（或 GUAQ 桌面端自带的
// Electron 运行时）即可，适合发给用户在「出问题的机器」上就地排查。
//
// 主流程与 diagnose-playback.mjs 一致：多轮模拟桌面端真实链路
// search → song → url(多级回退) → 直链体检 → 下载落地，统计各环节失败分布。
// 与开发版唯一差异：缓存体检同时探测打包版（%APPDATA%\GUAQ）与开发版目录。
//
// 用法（bat 已透传参数）：
//   diagnose.mjs                          # 默认 3 轮，测试歌「屋顶 周杰伦」
//   diagnose.mjs --rounds 5               # 自定义轮数（1~10）
//   diagnose.mjs --song "晴天|周杰伦|269" # 指定复测歌曲
import { handleMusicRequest, isPreviewSize, MUSIC_TOKEN } from '../server/music.ts'
import { mkdtemp, writeFile, readdir, stat, rm, mkdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

const PLATFORMS = [
  { server: 'netease', label: '网易云' },
  { server: 'tencent', label: 'QQ音乐' },
  { server: 'kugou', label: '酷狗' },
]
const DOWNLOAD_TIMEOUT_MS = 30_000

export async function main() {
  // ── 参数解析 ──
  const argv = process.argv.slice(2)
  const argOf = (flag) => {
    const i = argv.indexOf(flag)
    return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined
  }
  let rounds = Number(argOf('--rounds') || 3)
  if (!Number.isFinite(rounds) || rounds < 1 || rounds > 10) rounds = 3
  const songSpec = argOf('--song')
  let SONG = { name: '屋顶', artist: '周杰伦', duration: 319 }
  if (songSpec) {
    const [name = '', artist = '', dur = ''] = songSpec.split('|').map((s) => s.trim())
    if (name) SONG = { name, artist, duration: Number(dur) || 0 }
  }

  // ── 工具 ──
  async function musicReq(params) {
    const q = new URLSearchParams({ ...params, token: MUSIC_TOKEN })
    const t0 = Date.now()
    try {
      const resp = await handleMusicRequest(q)
      const body = await resp.json()
      return { status: resp.status, body, ms: Date.now() - t0 }
    } catch (e) {
      return { status: 0, body: null, ms: Date.now() - t0, error: String(e) }
    }
  }

  async function probeDirect(url) {
    // CDN 多不支持 HEAD，用 GET + Range: bytes=0-1 体检（与真实播放首包一致）
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 15_000)
    const t0 = Date.now()
    try {
      const resp = await fetch(url, {
        signal: ctrl.signal,
        headers: { Range: 'bytes=0-1', 'User-Agent': 'Mozilla/5.0' },
      })
      // Range 探测时 content-length 是分片大小（如 2），完整大小在 content-range 的 /后
      const crange = resp.headers.get('content-range')
      const total = crange ? Number(crange.split('/')[1]) : 0
      const len = total > 0 ? total : Number(resp.headers.get('content-length') || 0)
      const mime = resp.headers.get('content-type') || ''
      await resp.body?.cancel()
      return { ok: resp.ok, status: resp.status, mime, bytes: len, ms: Date.now() - t0 }
    } catch (e) {
      return {
        ok: false,
        status: 0,
        mime: '',
        bytes: 0,
        ms: Date.now() - t0,
        error: ctrl.signal.aborted ? '超时' : String(e),
      }
    } finally {
      clearTimeout(timer)
    }
  }

  async function downloadToTmp(url, file) {
    // 复刻桌面端 downloadTo：落盘 → 以真实字节数判片段（用 song.duration 由调用方传入）
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), DOWNLOAD_TIMEOUT_MS)
    const t0 = Date.now()
    try {
      const resp = await fetch(url, {
        signal: ctrl.signal,
        headers: { 'User-Agent': 'Mozilla/5.0' },
      })
      if (!resp.ok || !resp.body) {
        return {
          ok: false,
          reason: resp.status >= 500 || resp.status === 429 ? 'network' : 'upstream',
          ms: Date.now() - t0,
          error: `HTTP ${resp.status}`,
        }
      }
      const mime = resp.headers.get('content-type') || ''
      if (/text\/html|application\/json/i.test(mime)) {
        await resp.body.cancel()
        return { ok: false, reason: 'upstream', ms: Date.now() - t0, error: `非音频 ${mime}` }
      }
      await pipeline(Readable.fromWeb(resp.body), (await import('node:fs')).createWriteStream(file))
      const st = await stat(file)
      return { ok: true, bytes: st.size, ms: Date.now() - t0 }
    } catch (e) {
      return {
        ok: false,
        reason: 'network',
        ms: Date.now() - t0,
        error: ctrl.signal.aborted ? '下载超时' : String(e),
      }
    } finally {
      clearTimeout(timer)
    }
  }

  // ── 1) 环境体检：打包版与开发版两处缓存目录都探测 ──
  console.log('╔══════════════════════════════════════════════╗')
  console.log('║  GUAQ 桌面端播放链路诊断（时而无法播放排查）  ║')
  console.log('╚══════════════════════════════════════════════╝')
  console.log(
    `\n【环境】运行时 ${process.version}  测试歌「${SONG.name} ${SONG.artist}」${SONG.duration}s  轮数 ${rounds}`,
  )

  const appData = process.env.APPDATA || join(homedir(), 'AppData', 'Roaming')
  const cacheDirs = [
    { label: '打包版缓存', dir: join(appData, 'GUAQ', 'audio-cache') },
    { label: '备用位置缓存', dir: join(appData, 'liquid-glass-player', 'audio-cache') },
    { label: '开发版缓存', dir: join(process.cwd(), '.electron-data', 'audio-cache') },
  ]
  let foundCache = false
  for (const { label, dir } of cacheDirs) {
    if (!existsSync(dir)) continue
    foundCache = true
    console.log(`\n【${label}】${dir}`)
    const files = await readdir(dir)
    let total = 0
    let parts = 0
    let zeros = 0
    for (const f of files) {
      try {
        const st = await stat(join(dir, f))
        total += st.size
        if (f.endsWith('.part')) parts++
        if (st.size === 0) zeros++
      } catch {}
    }
    console.log(
      `  文件数 ${files.length}  总大小 ${(total / 1024 / 1024).toFixed(1)} MB / 上限 1024 MB`,
    )
    if (parts)
      console.log(`  ⚠ .part 残留 ${parts} 个 —— 下载中断痕迹（崩溃/超时），不参与命中但占空间`)
    if (zeros) console.log(`  ⚠ 0 字节文件 ${zeros} 个 —— 上游空文件落盘痕迹`)
    if (!parts && !zeros) console.log('  正常（无 .part 残留、无空文件）')
  }
  if (!foundCache) {
    console.log('\n【缓存体检】未找到任何缓存目录（尚未成功缓存过音频，或应用未在此机器运行过）')
  }

  // ── 2) 多轮全链路探测 ──
  const STEP_LABEL = {
    search: '搜索',
    song: '歌曲详情',
    url: '取直链',
    probe: '直链体检',
    download: '下载落地',
  }
  const fails = [] // { round, server, step, reason, error }
  const viaStats = new Map() // 'netease|直链渠道' -> count
  const tmp = await mkdtemp(join(tmpdir(), 'guaq-diag-'))
  const tmpCache = join(tmp, 'dl')
  await mkdir(tmpCache, { recursive: true })

  for (let r = 1; r <= rounds; r++) {
    console.log(`\n──── 第 ${r}/${rounds} 轮 ────`)
    for (const { server, label } of PLATFORMS) {
      const line = [`  [${label}]`]
      // search（API 约定：id 参数即搜索关键词）
      const s = await musicReq({
        server,
        type: 'search',
        id: `${SONG.name} ${SONG.artist}`,
        limit: '5',
      })
      const list = Array.isArray(s.body) ? s.body : (s.body?.result?.songs ?? s.body?.songs ?? [])
      if (s.status !== 200 || !list.length) {
        const empty200 = s.status === 200 && !list.length
        line.push(`搜索✗(HTTP ${s.status}${empty200 ? ' 结果空' : s.error ? ' ' + s.error : ''})`)
        fails.push({
          round: r,
          server: label,
          step: 'search',
          reason: empty200
            ? 'missing'
            : s.status >= 500 || s.status === 429
              ? 'network'
              : 'upstream',
          error: `HTTP ${s.status}${empty200 ? ' 结果空' : ''}`,
        })
        console.log(line.join(' '))
        continue
      }
      line.push(`搜索✓${s.ms}ms(${list.length}条)`)
      const first = list[0]
      const id = String(first.id ?? first.hash ?? '')
      const realName = String(first.name ?? SONG.name)
      const realArtist = Array.isArray(first.artist)
        ? first.artist.join('/')
        : String(first.artist ?? SONG.artist)

      // song 详情（meting 返回数组，取第一个）
      const sg = await musicReq({ server, type: 'song', id })
      if (sg.status !== 200 || !sg.body) {
        line.push(`详情✗(HTTP ${sg.status})`)
        fails.push({
          round: r,
          server: label,
          step: 'song',
          reason: sg.status >= 500 ? 'network' : 'upstream',
          error: `HTTP ${sg.status}`,
        })
        console.log(line.join(' '))
        continue
      }
      line.push(`详情✓${sg.ms}ms`)

      // url（走服务端多级回退，和桌面端 resolveAudio 同参；name/artist 用搜索命中的真实值）
      const u = await musicReq({
        server,
        type: 'url',
        id,
        name: realName,
        artist: realArtist,
        duration: String(SONG.duration),
      })
      const direct = u.body?.url ? String(u.body.url) : ''
      const via = u.body?.via ? String(u.body.via) : '(无)'
      const vk = `${label}|${via}`
      viaStats.set(vk, (viaStats.get(vk) || 0) + 1)
      if (u.body?.reason === 'preview-only') line.push('取直链⚠试听片段')
      if (!direct) {
        line.push(
          `取直链✗(HTTP ${u.status} via=${via}${u.body?.reason ? ' reason=' + u.body.reason : ''})`,
        )
        fails.push({
          round: r,
          server: label,
          step: 'url',
          reason:
            u.body?.reason === 'preview-only'
              ? 'preview-only'
              : u.status >= 500
                ? 'upstream'
                : 'missing',
          error: `HTTP ${u.status} via=${via}`,
        })
        console.log(line.join(' '))
        continue
      }
      line.push(`取直链✓${u.ms}ms via=${via}`)

      // 直链体检
      const p = await probeDirect(direct)
      if (!p.ok) {
        line.push(`体检✗(HTTP ${p.status} ${p.error || ''})`)
        fails.push({
          round: r,
          server: label,
          step: 'probe',
          reason: p.status >= 500 || p.status === 429 || p.status === 0 ? 'network' : 'upstream',
          error: `HTTP ${p.status} ${p.error || ''}`,
        })
        console.log(line.join(' '))
        continue
      }
      const probePreview = SONG.duration > 0 && p.bytes > 0 && isPreviewSize(p.bytes, SONG.duration)
      line.push(
        `体检✓${p.ms}ms HTTP ${p.status} ${p.mime.split(';')[0]} ${p.bytes ? (p.bytes / 1024 / 1024).toFixed(1) + 'MB' : ''}${probePreview ? ' ⚠疑似片段' : ''}`,
      )
      if (probePreview)
        fails.push({
          round: r,
          server: label,
          step: 'probe',
          reason: 'preview-only',
          error: '体检疑似片段',
        })

      // 下载落地（真实全量下载到临时目录，不污染用户缓存）
      const dl = await downloadToTmp(direct, join(tmpCache, `${server}-${r}.bin`))
      if (!dl.ok) {
        line.push(`落地✗(${dl.reason} ${dl.error || ''})`)
        fails.push({
          round: r,
          server: label,
          step: 'download',
          reason: dl.reason,
          error: dl.error || '',
        })
        console.log(line.join(' '))
        continue
      }
      const ratio = SONG.duration > 0 ? (dl.bytes / (SONG.duration * 16000)).toFixed(3) : '-'
      const previewAfter = SONG.duration > 0 && isPreviewSize(dl.bytes, SONG.duration)
      if (previewAfter) {
        line.push(`落地⚠片段(ratio=${ratio})`)
        fails.push({
          round: r,
          server: label,
          step: 'download',
          reason: 'preview-only',
          error: `ratio=${ratio}`,
        })
      } else {
        line.push(`落地✓${dl.ms}ms ${(dl.bytes / 1024 / 1024).toFixed(1)}MB ratio=${ratio}`)
      }
      console.log(line.join(' '))
      await rm(join(tmpCache, `${server}-${r}.bin`), { force: true })
    }
    if (r < rounds) await new Promise((ok) => setTimeout(ok, 2000))
  }

  // ── 3) 汇总结论 ──
  const total = rounds * PLATFORMS.length
  console.log(`\n══════ 汇总（${total} 次模拟播放）══════`)
  if (!fails.length) {
    console.log('  全部环节通过，未复现失败。')
    console.log('  建议：「时而无法播放」若仍存在，多半依赖特定歌曲/时段——')
    console.log('  可用 --song "歌名|歌手|时长秒" 指定复现的那首歌复测，或多跑几轮（--rounds 5）。')
  } else {
    const byStep = {}
    const byServer = {}
    const byReason = {}
    for (const f of fails) {
      byStep[f.step] = (byStep[f.step] || 0) + 1
      byServer[f.server] = (byServer[f.server] || 0) + 1
      byReason[f.reason] = (byReason[f.reason] || 0) + 1
    }
    console.log(
      '  失败按环节:',
      JSON.stringify(byStep),
      Object.fromEntries(Object.entries(byStep).map(([k, v]) => [k, STEP_LABEL[k] || k])),
    )
    console.log('  失败按平台:', JSON.stringify(byServer))
    console.log('  失败按原因:', JSON.stringify(byReason))
    console.log('\n  直链渠道分布:', JSON.stringify(Object.fromEntries(viaStats)))
    const worst = Object.entries(byStep).sort((a, b) => b[1] - a[1])[0]
    console.log(`\n  ★ 最脆弱环节：${STEP_LABEL[worst[0]] || worst[0]}（${worst[1]} 次失败）`)
    const hint = {
      network: '网络波动/上游 5xx·429——偶发失败主因；应用内失败会自动跳下一首，可考虑加自动重试',
      upstream: '上游接口/CDN 返回 403·404·非音频——直链渠道不稳，依赖多级回退是否命中',
      'preview-only': '上游只给试听片段——回退重搜也只命中片段时即无法播放（VIP/版权歌高发）',
      missing: '取源无直链——平台接口偶发返回空，或候选全被片段体检拦下',
    }
    for (const [reason, count] of Object.entries(byReason)) {
      if (hint[reason]) console.log(`    · ${reason} ×${count}：${hint[reason]}`)
    }
  }

  // 清理临时目录
  await rm(tmp, { recursive: true, force: true })
  console.log('\n诊断完成。请把本窗口的完整输出截图或复制，发回开发者。谢谢配合！')
}

await main()
