// 取源回退链的离线回归：假上游 + 真链路，断言「谁先被问、谁被重试、谁被赛跑抢先」。
//
// 为什么必须离线：这条链的失效方式全是**静默**的 —— 每一行代码都对，但
//   ① 同名候选明明能走官方 eapi 拿到完整音频，旧实现只问 gdstudio，于是整首被判「没版权」；
//   ② gdstudio 撞 Cloudflare 503 时单次重试不够，整首退化成 preview-only；
//   ③ 同曲延迟重试排在整条链末尾，一首「自身 id 有源」的歌要空跑 8 条候选才重试（实测 23.9s / 43.1s）。
// 这三种都不会抛异常，`check` / `lint` 也拦不住；只能把上游换成假的，把「调用次数、先后顺序、
// 耗时下界」钉死。覆盖范围对应 docs/取源失败修复说明.md §5-2 记的那笔欠账。
//
// 四条契约：
//   ① 第一轮命中即返回，不再触发同名重搜（省掉整轮搜索与 8 条候选直链）；
//   ② 2a：同名候选先走官方 eapi，命中后**不再**问 gdstudio；
//   ③ 2b：gdstudio 只对 5xx 重试（500ms→1000ms，共 3 次），4xx 一律不重试；
//   ④ 2c + race：延迟 2s 的同 id 重试与同名重搜并行，先命中先返回；两路都空才判 preview-only。
//
// 做法：用 esbuild 把真实的 server/music.ts 打包成 ESM，替换 globalThis.fetch 为假上游
// （eapi 的 POST body 是 AES 加密的，这里解出 ids 才能「按 id 给不同响应」），
// 然后直接调 handleMusicRequest。因此测的是**生产代码本身**，不是复制品。
//
// 用法：node scripts/resolve-fallback-verify.mjs
//      node scripts/resolve-fallback-verify.mjs --verbose  打印每次上游调用
import { build } from 'esbuild'
import { createDecipheriv } from 'node:crypto'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const verbose = process.argv.includes('--verbose')

// ── 假上游的基础件 ──
/** 假 CDN 用公网 IP 字面量：assertPublicTarget 对字面量直接判定，不做 DNS 解析 */
const CDN = 'https://1.1.1.1'
const jsonRes = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  })
const statusRes = (status) => new Response('', { status })
/** HEAD 只回 Content-Length：体检逻辑读的就是这个头 */
const headRes = (len) =>
  new Response(null, { status: 200, headers: { 'Content-Length': String(len) } })

const EAPI_KEY = Buffer.from('e82ckenh8dichen8', 'utf8')

/**
 * 从 eapi 的加密请求体里解出 song id。
 *
 * 体检/重试的断言必须能区分「当前曲」与「同名候选」，否则假上游只能按调用顺序猜，
 * 测试会随实现里的并发顺序漂移。eapi 的 body 是 `params=<hex>`，AES-128-ECB +
 * PKCS7，解出来是 `<path>-36cd479b6b5-<json>-36cd479b6b5-<sign>`。
 */
function eapiParams(init) {
  const body = typeof init?.body === 'string' ? init.body : ''
  const m = /params=([0-9A-Fa-f]+)/.exec(body)
  if (!m) return {}
  try {
    const d = createDecipheriv('aes-128-ecb', EAPI_KEY, null)
    const text = Buffer.concat([d.update(Buffer.from(m[1], 'hex')), d.final()]).toString('utf8')
    const json = text.split('-36cd479b6b5-')[1]
    return JSON.parse(json) ?? {}
  } catch {
    return {}
  }
}

function eapiSongId(init) {
  const ids = eapiParams(init)?.ids
  const one = Array.isArray(ids) ? ids[0] : ids
  return one === undefined || one === null ? '' : String(one)
}

// 只装一次 stub：测试里会有「赛跑落败后仍在后台跑」的任务，逐条恢复 fetch 会让它们
// 打到真实上游（既慢又脏），所以 route 可变、fetch 不变，进程结束时整体退出。
let route = () => statusRes(404)
let calls = []
globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === 'string' ? input : String(input.url)
  const method = String(init?.method || 'GET').toUpperCase()
  calls.push({ url, method })
  if (verbose) console.log(`    · ${method} ${url.slice(0, 110)}`)
  return route(url, method, init)
}

const useRoute = (fn) => {
  route = fn
  calls = []
}

const countCalls = (pred) => calls.filter(pred).length
const gdCallsFor = (id) =>
  countCalls((c) => c.url.includes('gdstudio') && c.url.includes(`&id=${encodeURIComponent(id)}`))

// ── 断言 ──
let failed = 0
let total = 0
function ok(cond, label, detail = '') {
  total += 1
  if (cond) console.log(`  ok  ${label}`)
  else {
    failed += 1
    console.log(`  ✗   ${label}${detail ? `（${detail}）` : ''}`)
  }
}
const section = (t) => console.log(`\n[${t}]`)
const delay = (ms) => new Promise((r) => setTimeout(r, ms))

// ── 打包真实实现 ──
const tmp = join(root, 'node_modules', '.cache', 'resolve-fallback-verify')
let handleMusicRequest
let MUSIC_TOKEN
try {
  mkdirSync(tmp, { recursive: true })
  const outfile = join(tmp, 'music.mjs')
  writeFileSync(
    join(tmp, 'entry.ts'),
    `export { handleMusicRequest, MUSIC_TOKEN } from '${root.replace(/\\/g, '/')}/server/music.ts'`,
  )
  await build({
    entryPoints: [join(tmp, 'entry.ts')],
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    packages: 'external', // @meting/core 只提供 ESM，保持外置由 node 直接加载
    logLevel: 'silent',
  })
  const mod = await import(pathToFileURL(outfile).href)
  handleMusicRequest = mod.handleMusicRequest
  MUSIC_TOKEN = mod.MUSIC_TOKEN

  /** 调一次 type=url，返回 { status, body, ms } */
  const requestUrl = async (params) => {
    const q = new URLSearchParams({
      server: 'netease',
      type: 'url',
      token: MUSIC_TOKEN,
      ...params,
    })
    const t0 = Date.now()
    const res = await handleMusicRequest(q)
    const body = await res.json().catch(() => ({}))
    return { status: res.status, body, ms: Date.now() - t0 }
  }

  // 每条的公共参数：同一首歌里 name/artist 必须「足够真」才能通过同名候选甄别
  const SONG = { name: '同名曲', artist: '测试歌手', duration: '263' }

  // ─────────────────────────────────────────────────────────────
  section('① 第一轮命中：不触发同名重搜')
  {
    useRoute((url, method) => {
      // br 与请求档位一致（eapi 请求 128）：体检现在按上游实际 br 算期望字节数，
      // 写 320000 配 5MB 就是「320k 的 263 秒只有 5MB」这种自相矛盾的样本，
      // 会被正确地判成试听片段。这里改成 128000，样本才自洽。
      if (url.includes('/eapi/song/enhance/player/url'))
        return jsonRes({ data: [{ url: `${CDN}/t1-full.mp3`, size: 5_000_000, br: 128000 }] })
      if (url.includes('/eapi/cloudsearch/pc')) return jsonRes({ result: { songs: [] } })
      if (url.includes('gdstudio')) return jsonRes({})
      if (method === 'HEAD') return headRes(5_000_000)
      return statusRes(404)
    })
    const r = await requestUrl({ id: '1001', ...SONG })
    ok(r.body.via === 'netease-meting', 'via=netease-meting', JSON.stringify(r.body))
    ok(r.body.rejected === 0, 'rejected=0（第一条候选即通过）', String(r.body.rejected))
    ok(
      countCalls((c) => c.url.includes('/eapi/cloudsearch/pc')) === 0,
      '第一轮命中后不发起同名重搜',
    )
  }

  // ─────────────────────────────────────────────────────────────
  section('② 2a：同名候选先走官方 eapi，命中即不再问 gdstudio')
  {
    const CUR = '2001'
    const ALT = '2002'
    useRoute((url, method, init) => {
      if (url.includes('/eapi/song/enhance/player/url')) {
        const id = eapiSongId(init)
        // 当前曲只给试听片段，同名候选给完整音频
        return id === ALT
          ? jsonRes({ data: [{ url: `${CDN}/t2-full.mp3`, size: 5_000_000, br: 128000 }] })
          : jsonRes({ data: [{ url: `${CDN}/t2-preview.mp3`, size: 300_000, br: 128000 }] })
      }
      if (url.includes('/eapi/cloudsearch/pc'))
        return jsonRes({
          result: {
            songs: [
              {
                id: Number(ALT),
                name: SONG.name,
                al: { name: '专辑' },
                ar: [{ name: SONG.artist }],
                dt: 263000,
              },
            ],
          },
        })
      if (url.includes('gdstudio')) return jsonRes({})
      if (method === 'HEAD') return headRes(url.includes('t2-full.mp3') ? 5_000_000 : 300_000)
      return statusRes(404)
    })
    const r = await requestUrl({ id: CUR, ...SONG })
    ok(r.body.via === 'netease-eapi-alt', 'via=netease-eapi-alt', JSON.stringify(r.body))
    ok(
      String(r.body.picked || '').startsWith(SONG.name),
      'picked 能反查到命中的版本',
      String(r.body.picked),
    )
    ok(gdCallsFor(ALT) === 0, '官方 eapi 命中后不再为同名候选请求 gdstudio')
    ok(r.body.rejected === 1, 'rejected=1（当前曲的试听片段被体检拦下）', String(r.body.rejected))
  }

  // ─────────────────────────────────────────────────────────────
  section('③ 2b：gdstudio 只对 5xx 重试（500ms→1000ms，共 3 次）')
  {
    const CUR = '3001'
    const ALT = '3002'
    let gdHits = 0
    useRoute((url, method, init) => {
      if (url.includes('/eapi/song/enhance/player/url')) {
        const id = eapiSongId(init)
        return id === ALT
          ? jsonRes({ data: [{ url: '' }] })
          : jsonRes({ data: [{ url: `${CDN}/t3-preview.mp3`, size: 300_000, br: 128000 }] })
      }
      if (url.includes('/eapi/cloudsearch/pc'))
        return jsonRes({
          result: {
            songs: [
              {
                id: Number(ALT),
                name: SONG.name,
                al: { name: '专辑' },
                ar: [{ name: SONG.artist }],
                dt: 263000,
              },
            ],
          },
        })
      if (url.includes('gdstudio')) {
        if (!url.includes(`&id=${ALT}`)) return jsonRes({})
        gdHits += 1
        // 前两次模拟 Cloudflare 503，第三次给完整 320k
        if (gdHits <= 2) return statusRes(503)
        return jsonRes({ url: `${CDN}/t3-full.mp3`, br: 320, size: 11_000_000 })
      }
      if (method === 'HEAD') return headRes(300_000)
      return statusRes(404)
    })
    const r = await requestUrl({ id: CUR, ...SONG })
    ok(r.body.via === 'netease-alt', 'via=netease-alt（第三次重试救回）', JSON.stringify(r.body))
    ok(gdHits === 3, '5xx 共请求 3 次（1 次 + 2 次重试）', `实际 ${gdHits}`)
    ok(r.ms >= 1500, '退避下界 500+1000ms 被遵守', `${r.ms}ms`)
  }

  // ─────────────────────────────────────────────────────────────
  section('④ 2b 反例：4xx 不重试，且 race 先返回 null 时仍等另一路')
  {
    const CUR = '3003'
    const ALT = '3004'
    useRoute((url, method, init) => {
      if (url.includes('/eapi/song/enhance/player/url')) {
        const id = eapiSongId(init)
        return id === ALT
          ? jsonRes({ data: [{ url: '' }] })
          : jsonRes({ data: [{ url: `${CDN}/t4-preview.mp3`, size: 300_000, br: 128000 }] })
      }
      if (url.includes('/eapi/cloudsearch/pc'))
        return jsonRes({
          result: {
            songs: [
              {
                id: Number(ALT),
                name: SONG.name,
                al: { name: '专辑' },
                ar: [{ name: SONG.artist }],
                dt: 263000,
              },
            ],
          },
        })
      if (url.includes('gdstudio')) return statusRes(404) // 4xx：不重试
      if (method === 'HEAD') return headRes(300_000)
      return statusRes(404)
    })
    const r = await requestUrl({ id: CUR, ...SONG })
    ok(
      r.status === 403 && r.body.reason === 'preview-only',
      '两路皆空 → 403 preview-only',
      JSON.stringify(r.body),
    )
    ok(gdCallsFor(ALT) === 1, '4xx 不为同名候选重试（只 1 次）', `实际 ${gdCallsFor(ALT)}`)
    ok(r.ms >= 1900, 'race 先拿到 null 后仍等延迟重试那一路', `${r.ms}ms`)
  }

  // ─────────────────────────────────────────────────────────────
  section('⑤ 2c：延迟 2s 的同 id 重试胜出')
  {
    const CUR = '4001'
    const ALT = '4002'
    let gdCur = 0
    useRoute((url, method, init) => {
      if (url.includes('/eapi/song/enhance/player/url')) {
        const id = eapiSongId(init)
        return id === ALT
          ? jsonRes({ data: [{ url: '' }] })
          : jsonRes({ data: [{ url: `${CDN}/t5-preview.mp3`, size: 300_000, br: 128000 }] })
      }
      if (url.includes('/eapi/cloudsearch/pc'))
        return jsonRes({
          result: {
            songs: [
              {
                id: Number(ALT),
                name: SONG.name,
                al: { name: '专辑' },
                ar: [{ name: SONG.artist }],
                dt: 263000,
              },
            ],
          },
        })
      if (url.includes('gdstudio')) {
        if (!url.includes(`&id=${CUR}`)) return jsonRes({})
        gdCur += 1
        // 第一轮空源，延迟重试那次给完整 320k
        if (gdCur === 1) return jsonRes({})
        return jsonRes({ url: `${CDN}/t5-full.mp3`, br: 320, size: 11_000_000 })
      }
      if (method === 'HEAD') return headRes(300_000)
      return statusRes(404)
    })
    const r = await requestUrl({ id: CUR, ...SONG })
    ok(r.body.via === 'gdstudio-retry', 'via=gdstudio-retry', JSON.stringify(r.body))
    ok(r.ms >= 1900, '重试确实等了 2s（不是立刻重发）', `${r.ms}ms`)
    ok(!r.body.picked, '网易云当前曲同 id 重试不带 picked（版本必然不变）', String(r.body.picked))
  }

  // ─────────────────────────────────────────────────────────────
  section('⑥ 2c 并行：同名重搜慢时，先命中的重试立即返回')
  {
    const CUR = '5001'
    const ALT = '5002'
    let gdCur = 0
    useRoute(async (url, method, init) => {
      if (url.includes('/eapi/song/enhance/player/url')) {
        const id = eapiSongId(init)
        // 同名候选的官方 eapi 故意拖 4s：用来证明「不被慢的那一路拖住」
        if (id === ALT) {
          await delay(4000)
          return jsonRes({ data: [{ url: '' }] })
        }
        return jsonRes({ data: [{ url: `${CDN}/t6-preview.mp3`, size: 300_000, br: 128000 }] })
      }
      if (url.includes('/eapi/cloudsearch/pc'))
        return jsonRes({
          result: {
            songs: [
              {
                id: Number(ALT),
                name: SONG.name,
                al: { name: '专辑' },
                ar: [{ name: SONG.artist }],
                dt: 263000,
              },
            ],
          },
        })
      if (url.includes('gdstudio')) {
        if (!url.includes(`&id=${CUR}`)) return jsonRes({})
        gdCur += 1
        if (gdCur === 1) return jsonRes({})
        return jsonRes({ url: `${CDN}/t6-full.mp3`, br: 320, size: 11_000_000 })
      }
      if (method === 'HEAD') return headRes(300_000)
      return statusRes(404)
    })
    const r = await requestUrl({ id: CUR, ...SONG })
    ok(r.body.via === 'gdstudio-retry', 'via=gdstudio-retry', JSON.stringify(r.body))
    ok(r.ms < 3900, '不被慢的同名重搜拖住（< 3.9s）', `${r.ms}ms`)
  }

  // ─────────────────────────────────────────────────────────────
  section('⑦ SSRF 复检：内网 / 云元数据直链必须被拒（size 路径与时长未知路径）')
  {
    // 7a：上游自带 size（gdstudio）→ 旧实现直接走 isPreviewSize、不发 HEAD，
    //     也就整段跳过了 assertPublicTarget，内网地址会被原样交给主进程下载
    useRoute((url, method) => {
      if (url.includes('/eapi/song/enhance/player/url')) return jsonRes({ data: [{ url: '' }] })
      if (url.includes('/eapi/cloudsearch/pc')) return jsonRes({ result: { songs: [] } })
      if (url.includes('gdstudio'))
        return jsonRes({
          url: 'https://169.254.169.254/latest/meta-data',
          br: 320,
          size: 11_000_000,
        })
      if (method === 'HEAD') return headRes(11_000_000)
      return statusRes(404)
    })
    const a = await requestUrl({ id: '6001', ...SONG })
    ok(
      countCalls((c) => c.url.includes('gdstudio')) > 0,
      'gdstudio 通道确实被问到（否则下面两条是空断言）',
    )
    ok(!a.body.url, '带 size 的内网直链不被采用', JSON.stringify(a.body))
    ok(countCalls((c) => c.url.includes('169.254.169.254')) === 0, '未对云元数据地址发起任何请求')

    // 7b：时长未知（duration=0）→ 旧实现在 isPreviewClip 开头直接放行，同样跳过复检
    useRoute((url, method) => {
      if (url.includes('/eapi/song/enhance/player/url'))
        return jsonRes({
          data: [{ url: 'http://127.0.0.1:8080/full.mp3', size: 5_000_000, br: 128000 }],
        })
      if (url.includes('/eapi/cloudsearch/pc')) return jsonRes({ result: { songs: [] } })
      if (url.includes('gdstudio')) return jsonRes({})
      if (method === 'HEAD') return headRes(5_000_000)
      return statusRes(404)
    })
    const b = await requestUrl({ id: '6002', name: SONG.name, artist: SONG.artist, duration: '0' })
    ok(
      countCalls((c) => c.url.includes('/eapi/song/enhance/player/url')) > 0,
      'eapi 通道确实被问到（否则下面两条是空断言）',
    )
    ok(!b.body.url, '时长未知时的内网直链不被采用', JSON.stringify(b.body))
    ok(countCalls((c) => c.url.includes('127.0.0.1')) === 0, '未对本机地址发起任何请求')
  }

  section('⑧ eapi 兜底通道：无损档请求更高码率，高音质档保持 128k')
  {
    const seen = []
    useRoute((url, method, init) => {
      if (url.includes('/eapi/song/enhance/player/url')) {
        const p = eapiParams(init)
        seen.push({ id: String(p?.ids), br: Number(p?.br) })
        if (String(p?.ids) === '7001') {
          return jsonRes({
            data: [{ url: `${CDN}/t7-lossless.flac`, size: 60_000_000, br: 1_600_000 }],
          })
        }
        return jsonRes({ data: [{ url: `${CDN}/t7-high.mp3`, size: 5_000_000, br: 128000 }] })
      }
      if (url.includes('/eapi/cloudsearch/pc')) return jsonRes({ result: { songs: [] } })
      if (url.includes('gdstudio')) return jsonRes({})
      if (method === 'HEAD') {
        return headRes(url.includes('t7-lossless.flac') ? 60_000_000 : 5_000_000)
      }
      return statusRes(404)
    })
    const lossless = await requestUrl({ id: '7001', ...SONG, quality: 'lossless' })
    ok(
      lossless.body.via === 'netease-meting' &&
        String(lossless.body.url || '').includes('t7-lossless.flac'),
      '无损档 eapi 兜底返回上游高码率直链',
      JSON.stringify(lossless.body),
    )
    ok(
      lossless.body.rejected === 0,
      '无损档高码率样本通过体检（rejected=0）',
      String(lossless.body.rejected),
    )
    ok(
      seen.some((x) => x.id === '7001' && x.br === 999000),
      '无损档 eapi 请求 br=999k（请求体按 bps 传 999000）',
      JSON.stringify(seen),
    )

    seen.length = 0
    const high = await requestUrl({ id: '7002', ...SONG, quality: 'high' })
    ok(
      high.body.via === 'netease-meting' && String(high.body.url || '').includes('t7-high.mp3'),
      '高音质档 eapi 兜底仍可用',
      JSON.stringify(high.body),
    )
    ok(
      seen.some((x) => x.id === '7002' && x.br === 128000),
      '高音质档 eapi 请求仍为 128k（请求体 128000）',
      JSON.stringify(seen),
    )
  }
  section('⑨ 方案 C：补充中继命中 + gdstudio 故障熔断（冷却期内不再空打）')
  {
    const CUR = '8001'
    const NEXT = '8002'
    let gdCur = 0
    process.env.GUAQ_NETEASE_RELAYS = 'https://relay.test/api?id={id}&br={br}'
    useRoute((url, method) => {
      if (url.includes('/eapi/song/enhance/player/url')) {
        // eapi 只给试听片段，迫使走回退链
        return jsonRes({ data: [{ url: `${CDN}/t8-preview.mp3`, size: 300_000, br: 128000 }] })
      }
      if (url.includes('/eapi/cloudsearch/pc')) return jsonRes({ result: { songs: [] } })
      // gdstudio 整站 521（故障期）：应重试 3 次后熔断
      if (url.includes('gdstudio')) {
        gdCur += 1
        return statusRes(521)
      }
      if (url.includes('relay.test')) {
        return jsonRes({ data: { items: [{ url: `${CDN}/t8-relay-full.mp3` }] } })
      }
      if (method === 'HEAD') {
        return headRes(url.includes('t8-relay-full.mp3') ? 5_000_000 : 300_000)
      }
      return statusRes(404)
    })
    const r = await requestUrl({ id: CUR, ...SONG })
    ok(r.body.via === 'relay', 'via=relay（补充中继命中）', JSON.stringify(r.body))
    ok(
      String(r.body.url || '').includes('t8-relay-full.mp3') &&
        countCalls((c) => c.url.includes(`id=${CUR}`) && c.url.includes('br=320')) > 0,
      '自定义中继模板的 {id}/{br} 占位符被正确替换',
      JSON.stringify(r.body),
    )
    ok(gdCur === 3, '故障实例 5xx 共请求 3 次（1 + 2 次重试）', `实际 ${gdCur}`)

    // 第二次请求：gdstudio 处于 60s 冷却期，直接跳过（0 次请求），不再为每首歌白等重试
    gdCur = 0
    useRoute((url, method) => {
      if (url.includes('/eapi/song/enhance/player/url')) {
        return jsonRes({ data: [{ url: `${CDN}/t8-next-full.mp3`, size: 5_000_000, br: 128000 }] })
      }
      if (url.includes('/eapi/cloudsearch/pc')) return jsonRes({ result: { songs: [] } })
      if (url.includes('gdstudio')) {
        gdCur += 1
        return statusRes(521)
      }
      if (method === 'HEAD') return headRes(5_000_000)
      return statusRes(404)
    })
    const r2 = await requestUrl({ id: NEXT, ...SONG })
    ok(r2.body.via === 'netease-meting', '冷却期不影响其它通道命中', JSON.stringify(r2.body))
    ok(gdCur === 0, '熔断后冷却期内不再请求故障 gdstudio 实例', `实际 ${gdCur}`)
    delete process.env.GUAQ_NETEASE_RELAYS
  }
  section('⑩ 星海音乐源：VIP 试听被拦后补全 + 音质档位映射 + high/lossless 排序')
  {
    // 10a：standard —— eapi 只给试听、其余候选全空 → 星海命中补全
    useRoute((url, method) => {
      if (url.includes('/eapi/song/enhance/player/url'))
        return jsonRes({ data: [{ url: `${CDN}/t10-preview.mp3`, size: 300_000, br: 128000 }] })
      if (url.includes('/eapi/cloudsearch/pc')) return jsonRes({ result: { songs: [] } })
      if (url.includes('yy.kxwa.top'))
        return jsonRes({ code: 200, url: 'http://1.1.1.1/t10-xinghai-full.mp3' })
      if (method === 'HEAD')
        return headRes(url.includes('t10-xinghai-full.mp3') ? 5_000_000 : 300_000)
      return statusRes(404)
    })
    const a = await requestUrl({ id: '9001', ...SONG })
    ok(a.body.via === 'xinghai', 'via=xinghai（公共音源补全）', JSON.stringify(a.body))
    ok(
      countCalls(
        (c) =>
          c.url.includes('yy.kxwa.top') &&
          c.url.includes('songmid=9001') &&
          c.url.includes('quality=128k'),
      ) > 0,
      'standard 档以 quality=128k 请求星海',
    )
    ok(a.body.rejected === 1, 'rejected=1（eapi 试听片段被体检拦下）', String(a.body.rejected))
    ok(
      String(a.body.url || '').includes('t10-xinghai-full.mp3'),
      '采用星海直链',
      String(a.body.url),
    )
  }
  {
    // 10b：high —— 星海与 gdstudio 同时可用时星海排在前面（quality=320k）
    useRoute((url, method) => {
      if (url.includes('/eapi/song/enhance/player/url')) return jsonRes({ data: [{ url: '' }] })
      if (url.includes('/eapi/cloudsearch/pc')) return jsonRes({ result: { songs: [] } })
      if (url.includes('yy.kxwa.top'))
        return jsonRes({ code: 200, url: 'http://1.1.1.1/t10-xinghai-320.mp3' })
      if (url.includes('gdstudio'))
        return jsonRes({ url: `${CDN}/t10-gd-320.mp3`, br: 320, size: 11_000_000 })
      if (method === 'HEAD') return headRes(11_000_000)
      return statusRes(404)
    })
    const b = await requestUrl({ id: '9002', ...SONG, quality: 'high' })
    ok(b.body.via === 'xinghai', 'high 档星海优先于 gdstudio', JSON.stringify(b.body))
    ok(
      countCalls((c) => c.url.includes('yy.kxwa.top') && c.url.includes('quality=320k')) > 0,
      'high 档以 quality=320k 请求星海',
    )
    ok(
      String(b.body.url || '').includes('t10-xinghai-320.mp3'),
      '采用星海 320k 直链',
      String(b.body.url),
    )
  }
  {
    // 10c：lossless —— 星海 502 落空后，后面的无损候选照常兜底，且星海请求用 quality=flac。
    // 注意：上面 ⑨ 已把 gdstudio 实例打进 60s 熔断冷却，这里兜底命中会落到 eapi 无损。
    useRoute((url, method) => {
      if (url.includes('/eapi/song/enhance/player/url'))
        return jsonRes({
          data: [{ url: `${CDN}/t10-lossless.flac`, size: 60_000_000, br: 1_600_000 }],
        })
      if (url.includes('/eapi/cloudsearch/pc')) return jsonRes({ result: { songs: [] } })
      if (url.includes('yy.kxwa.top'))
        return jsonRes({ code: 502, msg: '统一上游请求失败：upstream HTTP 404' })
      if (url.includes('gdstudio'))
        return jsonRes({ url: `${CDN}/t10-gd-lossless.flac`, br: 999, size: 30_000_000 })
      if (method === 'HEAD') return headRes(60_000_000)
      return statusRes(404)
    })
    const c = await requestUrl({ id: '9003', ...SONG, quality: 'lossless' })
    ok(
      c.body.via === 'netease-meting',
      'lossless 档星海失败后 eapi 无损兜底',
      JSON.stringify(c.body),
    )
    ok(
      countCalls((c2) => c2.url.includes('yy.kxwa.top') && c2.url.includes('quality=flac')) > 0,
      'lossless 档以 quality=flac 请求星海',
    )
  }
} finally {
  rmSync(tmp, { recursive: true, force: true })
}

console.log(`\n${total - failed}/${total} 项通过`)
if (failed) {
  console.log(`${failed} 项未通过`)
  process.exit(1)
}
process.exit(0)
