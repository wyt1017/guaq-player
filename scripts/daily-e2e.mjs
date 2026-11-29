// 日推端到端演练（**走真实上游**，与 daily-verify 的纯函数自检互补）。
//
//   node scripts/daily-e2e.mjs             # 用「热歌榜前 12 首」当收听历史，跑一次完整生成
//   node scripts/daily-e2e.mjs --salt 2    # 模拟连点两次「换一批」
//   node scripts/daily-e2e.mjs --offline   # 只跑本地纯函数，不发网络（冒烟用）
//
// 为什么需要它：`daily:verify` 只能证明「纯函数约束成立」，证明不了「上游真的有货」。
// 这次改动的两条酷狗通道（风格日推、歌手搜索）失效时不会抛错，只会静默变回网易候选——
// 那种退化在界面上看不出来，必须把「按来源分布 / 单歌手重复 / 非演唱版混入」打出来看。
//
// 实现要点：
//   1. 用 esbuild 打包 `server/music.ts`，把渲染层的 `/api/music` 请求接到
//      `handleMusicRequest` 上——测的是**真实链路**，不是另写一份请求；
//   2. stub 一份最小 localStorage，塞进合成的 `guaq.stats`；
//   3. 断言只看「能证明质量崩了」的硬指标，不评价口味。
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = process.cwd()
const dir = path.join(root, 'logs', '.daily-e2e')
const args = process.argv.slice(2)
const saltArg = args.includes('--salt') ? Number(args[args.indexOf('--salt') + 1]) || 0 : 0
const offline = args.includes('--offline')

await mkdir(dir, { recursive: true })

// ── 1. 服务端（打成 ESM 供本脚本 import）────────────────────────────────
const srvOut = path.join(dir, 'music.mjs')
await build({
  entryPoints: [path.join(root, 'server/music.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: srvOut,
  logLevel: 'error',
  external: ['@meting/core', 'aes-js', 'koffi'],
})
const S = await import(pathToFileURL(srvOut).href)

// ── 2. localStorage stub ───────────────────────────────────────────────
const store = new Map()
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
  key: (i) => [...store.keys()][i] ?? null,
  get length() {
    return store.size
  },
}

// ── 3. 把同源 /api/music 请求转给 handleMusicRequest（其余透传）──────────
const realFetch = globalThis.fetch
globalThis.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : String(input?.url || input)
  if (url.startsWith('/api/music')) {
    const q = new URLSearchParams(url.slice(url.indexOf('?') + 1))
    return S.handleMusicRequest(q)
  }
  return realFetch(input, init)
}

// ── 4. 合成收听历史：真实网易云曲目（热歌榜前 12 首），连续 5 天完播 ──────
const dayKey = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`

if (!offline) {
  const res = await S.handleMusicRequest(
    new URLSearchParams({ server: 'netease', type: 'playlist', id: '3778678' }),
  )
  const list = (await res.json()).slice(0, 12)
  const total = {}
  const days = {}
  for (let d = 0; d < 5; d++) {
    const dt = new Date()
    dt.setDate(dt.getDate() - d)
    const m = {}
    for (const s of list) {
      const key = `netease:${s.id}`
      total[key] = {
        key,
        name: s.name,
        artist: (s.artist || []).join('/'),
        plays: 2,
        starts: 3,
        seconds: 480,
        duration: s.duration || 240,
        cover: s.cover,
      }
      m[key] = { plays: 2, starts: 3, seconds: 480 }
    }
    days[dayKey(dt)] = m
  }
  store.set('guaq.stats', JSON.stringify({ days, total, hours: {} }))
  console.log(`收听历史：${list.length} 首（热歌榜前 ${list.length}）`)
} else {
  console.log('离线模式：不构造历史，仅验证冷启动路径')
}

// ── 5. 跑日推 ──────────────────────────────────────────────────────────
const dailyOut = path.join(dir, 'daily.mjs')
await build({
  entryPoints: [path.join(root, 'src/lib/dailyRecommend.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: dailyOut,
  logLevel: 'error',
})
const D = await import(pathToFileURL(dailyOut).href)

// 可播性缓存单独打一份：验证「换掉的歌确实被记成播不了」，而不是只换了界面
const playOut = path.join(dir, 'playability.mjs')
await build({
  entryPoints: [path.join(root, 'src/lib/daily/playability.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: playOut,
  logLevel: 'error',
})
const P = await import(pathToFileURL(playOut).href)

// 模拟「换一批」：先按顺序把 salt 推到目标值
for (let i = 0; i < saltArg; i++) {
  await D.getDailyRecommend([], true)
}
const t0 = Date.now()
const snap = await D.getDailyRecommend([], false)
const ms = Date.now() - t0

// ── 6. 报告 ────────────────────────────────────────────────────────────
const bySource = {}
const byChannel = {}
const artistCount = new Map()
const violations = []
for (const s of snap.songs) {
  const src = s.source ?? 'netease'
  bySource[src] = (bySource[src] || 0) + 1
  const a = (s.artists || '').split(/[/&、,，]/)[0]?.trim() || ''
  if (a) artistCount.set(a, (artistCount.get(a) || 0) + 1)
  if (s.duration && s.duration < 45) violations.push(`时长过短：${s.name}（${s.duration}s）`)
}
for (const [k, v] of Object.entries(snap.breakdown)) byChannel[k] = v
const dupArtists = [...artistCount.entries()].filter(([, n]) => n > 2)

console.log(
  `\n耗时 ${ms}ms ｜ 出 ${snap.songs.length} 首 ｜ origin=${snap.origin} ｜ salt=${snap.salt}`,
)
console.log('通道构成:', byChannel)
console.log(`替补队列: ${snap.reserve.length} 首`)
console.log('来源分布:', bySource)
console.log('酷狗风格标签:', snap.profile.kgTags.join(' / ') || '(无)')
console.log('召回量:', snap.recall)
if (snap.recall.seed)
  console.log(
    `种子核验: 候选 ${snap.recall.seed.candidates} → 正版 ${snap.recall.seed.canonical} / 恢复 ${snap.recall.seed.recovered} / 待定 ${snap.recall.seed.unverified}；丢弃 ${snap.recall.seed.textRejected + snap.recall.seed.rejected + snap.recall.seed.searchFailed}（文本 ${snap.recall.seed.textRejected} / 翻唱 ${snap.recall.seed.rejected} / 失败 ${snap.recall.seed.searchFailed}）`,
  )
if (snap.playability)
  console.log(
    `批次可播性: 探测 ${snap.playability.probed} / 缓存跳过 ${snap.playability.cachedSkip} / 换掉 ${snap.playability.replacedDead + snap.playability.replacedPartial} / 留空 ${snap.playability.droppedDead} / 待定 ${snap.playability.unknown}`,
  )
if (dupArtists.length)
  console.log('单歌手超 2 首:', dupArtists.map(([a, n]) => `${a}×${n}`).join(', '))
if (violations.length) console.log('可疑曲目:', violations.join('; '))

console.log('\n全部曲目:')
snap.songs.forEach((s, i) => {
  console.log(
    ` ${String(i + 1).padStart(2)}. [${s.source}] ${s.name} — ${s.artists}${s.duration ? `（${s.duration}s）` : ''}`,
  )
})

// ── 7. 硬指标断言（只拦「质量崩了」）────────────────────────────────────
// ── 逐首取源（可选）：真正把 20 首都请求一遍，量化「点了能不能播」──────
let playStats = null
if (args.includes('--playcheck') && !offline) {
  playStats = { ok: 0, partial: 0, dead: 0, unknown: 0, detail: [] }
  for (const s of snap.songs) {
    const q = new URLSearchParams({
      server: s.source ?? 'netease',
      type: 'url',
      id: String(s.id),
      token: S.MUSIC_TOKEN,
    })
    try {
      const res = await S.handleMusicRequest(q)
      const body = await res.json()
      if (body?.url) {
        playStats.ok++
        playStats.detail.push(`ok      ${s.name}`)
      } else if (body?.reason === 'preview-only') {
        playStats.partial++
        playStats.detail.push(`partial ${s.name}`)
      } else if (body?.error) {
        playStats.unknown++
        playStats.detail.push(`unknown ${s.name}（${body.error}）`)
      } else {
        playStats.dead++
        playStats.detail.push(`dead    ${s.name}`)
      }
    } catch (e) {
      playStats.unknown++
      playStats.detail.push(`unknown ${s.name}（${e.message}）`)
    }
  }
  console.log(
    `\n逐首取源: 可播 ${playStats.ok} / 试听 ${playStats.partial} / 无源 ${playStats.dead} / 待定 ${playStats.unknown}`,
  )
  if (playStats.dead || playStats.partial)
    console.log(playStats.detail.filter((d) => !d.startsWith('ok')).join('\n'))
}
// ── 换歌演练：把第 4 首当成「取不到源」，看是否被替补顶上 ────────────
let swapInfo = '未触发'
let victimKey = ''
if (snap.songs.length > 4 && snap.reserve.length > 0) {
  const victim = snap.songs[3]
  const before = `${victim.source}:${victim.id}`
  victimKey = before
  const swap = D.swapFailedSong(before)
  if (swap) {
    const after = `${swap.snapshot.songs[3].source}:${swap.snapshot.songs[3].id}`
    swapInfo = after !== before ? '成功' : '位置未变（异常）'
    console.log(`\n换歌演练：${victim.name} → ${swap.added.name}（${swapInfo}）`)
    console.log(`  替补剩余 ${swap.snapshot.reserve.length} 首`)
    console.log(`  已记入可播性缓存（7 天内不再推）：${P.isKnownBad(before)}`)
  } else {
    swapInfo = '无替补可用'
    console.log('\n换歌演练：无替补可用（返回 null，保留原曲）')
  }
}

const checks = [
  ['批次数 ≥ 16', snap.songs.length >= 16, `实际 ${snap.songs.length}`],
  ['单歌手 ≤ 2 首', dupArtists.length === 0, dupArtists.map(([a, n]) => `${a}×${n}`).join(',')],
  ['无 45 秒以下的碎片', violations.length === 0, violations.join(';')],
  // 酷狗只保留免费曲（pay_type=0），某些批次天然为 0——这不等于通道坏了。
  // 要守的是「别把一大把取不到源的曲目塞进来」，所以上限 3 首。
  ['酷狗占比合理（≤3）', (bySource.kugou || 0) <= 3, `kugou=${bySource.kugou || 0}`],
  [
    '替补队列可用（≥5 首，且与本批不重复）',
    snap.reserve.length >= 5 &&
      !snap.reserve.some((r) =>
        snap.songs.some(
          (x) => x.id === r.id && (x.source ?? 'netease') === (r.source ?? 'netease'),
        ),
      ),
    `reserve=${snap.reserve.length}`,
  ],
  ['换歌演练成功', swapInfo === '成功' || swapInfo === '无替补可用', swapInfo],
  ['失败曲目已写入可播性缓存', swapInfo !== '成功' || P.isKnownBad(victimKey), '未命中缓存'],
  ['批次可播性报告存在', offline || !!snap.playability, '缺少 playability'],
  [
    '种子核验认回正版（热榜历史 canonical ≥4）',
    offline || (snap.recall.seed && snap.recall.seed.canonical >= 4),
    offline ? 'offline' : JSON.stringify(snap.recall.seed),
  ],
  [
    '逐首取源可播率 ≥19/20（仅在 --playcheck）',
    !playStats || playStats.ok >= 19,
    playStats ? `ok=${playStats.ok}` : '未开启',
  ],
]

let failed = 0
console.log('')
for (const [name, ok, detail] of checks) {
  if (ok) console.log(`  ok  ${name}`)
  else {
    failed++
    console.error(`FAIL  ${name} —— ${detail}`)
  }
}
if (failed > 0) process.exitCode = 1
