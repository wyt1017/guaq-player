// 用真实搜索结果复现 SearchPage 的去重/计数/过滤逻辑，定位「角标 50 但只显示 20」的根因。
import { createHash } from 'node:crypto'
import aesjs from 'aes-js'

function eapiEncrypt(path, bodyObj) {
  const bodyStr = JSON.stringify(bodyObj)
  const sign = createHash('md5').update(`nobody${path}use${bodyStr}md5forencrypt`).digest('hex')
  const payload = `${path}-36cd479b6b5-${bodyStr}-36cd479b6b5-${sign}`
  const key = Buffer.from('e82ckenh8dichen8', 'utf8')
  const padded = aesjs.padding.pkcs7.pad(Buffer.from(payload, 'utf8'))
  const ecb = new aesjs.ModeOfOperation.ecb(key)
  return { params: Buffer.from(ecb.encrypt(padded)).toString('hex').toUpperCase() }
}
const UA =
  'Mozilla/5.0 (Linux; Android 9; MI 8 Build/PKQ1.180729.001; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/74.0.3729.136 Mobile Safari/537.36'
async function post(path, body) {
  const enc = eapiEncrypt(path, body)
  const res = await fetch(`https://music.163.com${path.replace('/api/', '/eapi/')}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': UA,
      Referer: 'https://music.163.com',
    },
    body: new URLSearchParams(enc).toString(),
  })
  return JSON.parse(await res.text())
}

// ── 复刻 SearchPage 的 dedupeSongs ──
function normalizeTitle(name) {
  return name
    .replace(/[(（[【].*?[)）\]】]/g, '')
    .split(/[－—~～-]/)[0]
    .replace(/[\uFF01-\uFF5E]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/\s+/g, '')
    .toLowerCase()
}
const keyOf = (s) => `${s.source ?? 'netease'}:${s.id}`

function dedupeSongs(songs) {
  const byTitle = new Map()
  for (const s of songs) {
    const t = normalizeTitle(s.name)
    const artist = s.artists?.replace(/\s+/g, '').toLowerCase() ?? ''
    const titleKey = `${t}\u0000${artist}`
    const src = s.source ?? 'netease'
    const existing = byTitle.get(titleKey)
    if (!existing) {
      byTitle.set(titleKey, { ...s, sources: [{ id: s.id, source: src }] })
    } else {
      const list = existing.sources ?? [{ id: existing.id, source: existing.source ?? 'netease' }]
      if (!list.some((x) => x.source === src)) {
        existing.sources = [...list, { id: s.id, source: src }]
      }
      if (!existing.cover && s.cover) existing.cover = s.cover
    }
  }
  return Array.from(byTitle.values())
}

// ── 拉三平台真实结果 ──
const KW = '周杰伦'
const SOURCES = ['netease', 'tencent', 'kugou']
const batches = []
for (const src of SOURCES) {
  let r
  try {
    r = await post('/api/cloudsearch/pc', { s: KW, type: 1, limit: 50, total: 'true', offset: 0 })
  } catch {
    r = null
  }
  const songs = (r?.result?.songs || []).map((s) => ({
    id: s.id,
    name: s.name,
    artists: (s.ar || []).map((a) => a.name).join(', '),
    duration: s.dt ? Math.round(s.dt / 1000) : undefined,
    source: src,
  }))
  batches.push(songs)
  console.log(`${src}: ${songs.length} 条`)
  await new Promise((r) => setTimeout(r, 300))
}

const raw = batches.flat()
console.log(`\n原始合计: ${raw.length}`)

const merged = dedupeSongs(raw)
console.log(`去重后 merged: ${merged.length}`)

const counts = { netease: 0, tencent: 0, kugou: 0 }
for (const s of merged) {
  for (const x of s.sources ?? [{ source: s.source ?? 'netease' }]) {
    if (x.source) counts[x.source] = (counts[x.source] ?? 0) + 1
  }
}
console.log('counts（角标用）:', JSON.stringify(counts))

for (const f of ['netease', 'tencent', 'kugou']) {
  const results = merged.filter((s) =>
    (s.sources ?? [{ source: s.source }]).some((x) => x.source === f),
  )
  console.log(
    `filter=${f}: results=${results.length}  counts.${f}=${counts[f]}  ${results.length === counts[f] ? '✅一致' : '❌不一致'}`,
  )
}

// 找出「sources 含 netease」但可能被误算的条目
console.log('\n=== sources 含 netease 的条目明细（前 30）===')
const ne = merged.filter((s) => (s.sources ?? []).some((x) => x.source === 'netease'))
console.log('总数:', ne.length)
for (const s of ne.slice(0, 30)) {
  console.log(
    `  ${s.name.slice(0, 28).padEnd(30)} | sources=${JSON.stringify(s.sources.map((x) => x.source))} | 主source=${s.source}`,
  )
}
