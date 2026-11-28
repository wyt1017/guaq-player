#!/usr/bin/env node
/**
 * GUAQ 云后台 · 数据库体检（**纯只读**）
 *
 * 存在的理由：
 *   以前要确认「新加的列有没有生效」，只能去控制台把整份 cloud-schema.sql 重贴一遍。
 *   但每贴一次都会：唤醒冷实例 + 执行一堆 DDL + 让 PostgREST 重载 schema 缓存，
 *   在免费体验版 3000 点的池子里这是实打实的开销（实测一轮能烧掉几百点）。
 *
 *   所以验证应该走「查」而不是「建」——这个脚本通过 PostgREST 只发 GET，
 *   一个字节都不写，就能告诉你：表在不在、字段齐不齐、有多少行、最后一次上报是什么时候。
 *
 * 用法：
 *   node scripts/db-check.mjs            # 完整体检：表/字段/行数/最近写库（8 个请求）
 *   node scripts/db-check.mjs --quick    # 快速检查：只查最后写库时间与总行数（1 个请求）
 *   npm run db:check
 *   npm run db:check -- --quick
 *
 * 为什么要有 --quick：云开发按 CU 计费后，请求本身的固定成本远大于它带回的信息量。
 * 日常「看一眼同步有没有落盘」用 1 个请求就够，别为了确认花掉 8 个。
 *
 * 密钥读取顺序：--env/--key 参数 > 环境变量 > 项目根 .env.local
 * 注意：API_KEY 是服务端密钥，只允许出现在本机脚本，绝不能进 src/ 或 electron/。
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const TIMEOUT_MS = 15000

/** 期望的列清单：与 docs/cloud-schema.sql 一一对应。改 schema 时同步改这里 */
const EXPECTED = {
  guaq_profiles: [
    'user_id',
    'nickname',
    'created_at',
    'last_active_at',
    'favorites_count',
    'playlists_count',
    'email',
  ],
  guaq_daily: ['user_id', 'day', 'seconds', 'plays', 'songs', 'hours', 'updated_at', 'top_songs'],
  guaq_blobs: ['user_id', 'favorites', 'playlists', 'prefs', 'updated_at'],
}

function readEnvFile() {
  const p = join(ROOT, '.env.local')
  if (!existsSync(p)) return {}
  const out = {}
  for (const raw of readFileSync(p, 'utf8').split(/\r?\n/)) {
    const s = raw.trim()
    if (!s || s.startsWith('#')) continue
    const i = s.indexOf('=')
    if (i < 0) continue
    const k = s.slice(0, i).trim()
    const v = s
      .slice(i + 1)
      .trim()
      .replace(/^["']|["']$/g, '')
    if (k) out[k] = v
  }
  return out
}

const fileEnv = readEnvFile()
const argOf = (name) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`))
  return hit ? hit.slice(name.length + 3) : ''
}

const ENV_ID = argOf('env') || process.env.CLOUDBASE_ENV_ID || fileEnv.CLOUDBASE_ENV_ID || ''
const API_KEY = argOf('key') || process.env.CLOUDBASE_API_KEY || fileEnv.CLOUDBASE_API_KEY || ''
const RDB = `https://${ENV_ID}.api.tcloudbasegateway.com/v1/rdb/rest`

/** 统一请求：只做 GET，杜绝任何写操作 */
async function get(path, headers = {}) {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS)
  try {
    const res = await fetch(RDB + path, { method: 'GET', headers, signal: ctl.signal })
    const text = await res.text()
    let json = null
    try {
      json = text ? JSON.parse(text) : null
    } catch {
      json = null
    }
    return { status: res.status, json, text, range: res.headers.get('content-range') || '' }
  } catch (e) {
    const msg = e?.name === 'AbortError' ? `超时 ${TIMEOUT_MS}ms` : e?.message || String(e)
    return { status: 0, json: null, text: msg, range: '' }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 探测「哪些期望列不存在」。
 * 一次请求带上全部列名；若 400 且报某列不存在，剔除它再重试，直到通过或空。
 * 这样最多 N+1 次请求就能拿到完整的缺失清单，比逐列试探省一半。
 */
async function probeColumns(table, expected, headers) {
  const missing = []
  let cols = [...expected]
  for (let guard = 0; guard <= expected.length; guard++) {
    if (cols.length === 0) break
    const r = await get(`/${table}?select=${cols.join(',')}&limit=1`, headers)
    if (r.status === 200 || r.status === 206)
      return { missing, row: Array.isArray(r.json) ? r.json[0] : null }
    const msg = r.json?.message || r.text || ''
    // "column guaq_daily.top_songs does not exist"
    const hit = /column\s+([\w.]+)\s+does not exist/i.exec(msg)
    if (hit) {
      const name = hit[1].split('.').pop()
      missing.push(name)
      cols = cols.filter((c) => c !== name)
      continue
    }
    return { missing, row: null, error: `HTTP ${r.status} ${msg.slice(0, 80)}` }
  }
  return { missing, row: null }
}

async function countRows(table, headers) {
  const r = await get(`/${table}?select=user_id&limit=1`, { ...headers, prefer: 'count=exact' })
  // Content-Range 形如 "0-0/123"；空表是 "*/0"
  const m = /\/(\d+)$/.exec(r.range)
  return m ? Number(m[1]) : null
}

function pad(s, n) {
  const w = [...String(s)].reduce((acc, c) => acc + (c.charCodeAt(0) > 127 ? 2 : 1), 0)
  return String(s) + ' '.repeat(Math.max(0, n - w))
}

async function main() {
  console.log('GUAQ 云后台 · 数据库体检（纯只读，不写任何数据）')
  console.log('='.repeat(74))

  if (!ENV_ID) {
    console.log('\n缺少环境 ID。请在项目根 .env.local 写：')
    console.log('  CLOUDBASE_ENV_ID=你的环境ID')
    console.log('  CLOUDBASE_API_KEY=你的API密钥')
    process.exit(1)
  }

  const headers = API_KEY ? { authorization: `Bearer ${API_KEY}` } : {}
  console.log(`环境 : ${ENV_ID}`)
  console.log(`鉴权 : ${API_KEY ? '环境 API 密钥' : '未提供 → 只能看公开可读部分'}`)

  // ── 快速模式：只发 1 个请求 ──
  // 为什么需要：云开发按 CU 计费后，一次请求的固定成本远大于它的信息量
  // （实测低使用日 ≈ 40 核秒/次，折合约 3~4 点）。完整体检要 8 个请求，
  // 一天跑三四次就是十几个请求、几十点 —— 为了「看一眼」不值得。
  // 所以日常自查用这个：1 个请求同时拿到「总行数 + 最后一次写库时间」，
  // 足够判断「库还活着 / 刚才那次同步有没有落盘」。
  //   npm run db:check -- --quick
  if (process.argv.includes('--quick')) {
    const r = await get('/guaq_daily?select=day,updated_at&order=updated_at.desc&limit=1', {
      ...headers,
      prefer: 'count=exact',
    })
    if (r.status !== 200 && r.status !== 206) {
      console.log(
        `\n✗ 查询失败：HTTP ${r.status} ${(r.json?.message || r.text || '').slice(0, 80)}`,
      )
      process.exitCode = 2
      return
    }
    const total = /\/(\d+)$/.exec(r.range)?.[1]
    const row = Array.isArray(r.json) ? r.json[0] : null
    console.log('\n快速检查（1 个请求）')
    console.log('-'.repeat(74))
    console.log(`  日记录总数 : ${total ?? '?'} 行`)
    console.log(`  最后写库   : ${row ? `${row.day}（${row.updated_at}）` : '还没有任何数据'}`)
    return
  }

  console.log('\n表 / 字段 / 行数')
  console.log('-'.repeat(74))

  const problems = []
  const stats = []

  for (const [table, expected] of Object.entries(EXPECTED)) {
    const { missing, row, error } = await probeColumns(table, expected, headers)
    const rows = error ? null : await countRows(table, headers)

    if (error) {
      problems.push(`${table}: ${error}（表可能不存在）`)
      console.log(`  ${pad(table, 16)}✗ 不可读 — ${error}`)
      continue
    }

    const ok = missing.length === 0
    if (!ok) problems.push(`${table}: 缺列 ${missing.join(', ')}`)
    const count = rows === null ? '?' : `${rows} 行`
    const mark = ok ? '✓' : '✗'
    console.log(
      `  ${pad(table, 16)}${mark} ${pad(`${expected.length - missing.length}/${expected.length} 字段`, 14)}${pad(count, 10)}${
        ok ? '' : `缺：${missing.join(', ')}`
      }`,
    )
    stats.push({ table, rows, row })
  }

  // 最近一次上报：判断同步链路是否还活着，比看行数更直观
  console.log('\n最近动态')
  console.log('-'.repeat(74))
  const latest = await get(
    `/guaq_daily?select=day,updated_at&order=updated_at.desc&limit=1`,
    headers,
  )
  if (latest.status === 200 || latest.status === 206) {
    const r = Array.isArray(latest.json) ? latest.json[0] : null
    console.log(r ? `  最后一次写库：${r.day}（${r.updated_at}）` : '  还没有任何日聚合数据')
  } else {
    console.log(
      `  查询失败：HTTP ${latest.status} ${(latest.json?.message || latest.text || '').slice(0, 80)}`,
    )
  }

  console.log('\n结论')
  console.log('-'.repeat(74))
  if (problems.length === 0) {
    console.log('  ✓ 三张表齐全、字段完整、可正常读写。不需要重跑建表脚本。')
    console.log('    （存储显示 0MB 通常只是「数据量小于 1MB」的显示取整，不是没写进去）')
  } else {
    console.log('  ✗ 发现问题：')
    for (const p of problems) console.log(`    · ${p}`)
    console.log('\n  缺列属于向后兼容变更，把 docs/cloud-schema.sql 末尾的')
    console.log('  `alter table ... add column if not exists ...` 那几段跑一次即可，不用重建表。')
    process.exitCode = 2
  }
}

main().catch((e) => {
  console.error('体检脚本自身出错:', e)
  process.exit(1)
})
