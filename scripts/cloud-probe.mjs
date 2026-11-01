#!/usr/bin/env node
/**
 * GUAQ 云后台连通性探测（阶段 0 · PostgreSQL 版）
 *
 * 环境实测：云开发体验版给的是 **PostgreSQL**，不是文档型数据库。
 * 所以数据访问走 PostgREST 风格 REST：
 *     https://{envId}.api.tcloudbasegateway.com/v1/rdb/rest/{table}
 * 而不是 /v1/database/instances/... 那套文档库路径。
 *
 * 这个脚本在写业务代码之前回答四个只能实测的问题：
 *   1. 网关在国内的真实延迟（决定「不用梯子」是否成立）
 *   2. 鉴权用哪种头能过：Authorization: Bearer / apikey / x-api-key
 *   3. 三张表是否已建、能否被读到（PostgREST 的表必须暴露给对应角色）
 *   4. 能否写入一行（免费环境常有的隐藏限制就卡在写权限上）
 *
 * 用法：
 *   1. 项目根建 .env.local（已被 .gitignore 的 *.local 覆盖）：
 *        CLOUDBASE_ENV_ID=你的环境ID          # 控制台「环境概览」里的那一串，不是资源ID
 *        CLOUDBASE_API_KEY=你的API密钥
 *   2. node scripts/cloud-probe.mjs
 *      或 node scripts/cloud-probe.mjs --env=xxx --key=yyy
 *
 * 注意：API_KEY 是服务端密钥，只允许出现在本机脚本，绝不能进 src/ 或 electron/。
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const TIMEOUT_MS = 15000

/** 手写 .env.local 解析：不为了一个脚本引入 dotenv */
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

const HOST = `https://${ENV_ID}.api.tcloudbasegateway.com`
const RDB = `${HOST}/v1/rdb/rest`

/** 三张业务表：探测顺序 = 依赖顺序（与 docs/cloud-schema.sql 保持一致） */
const TABLES = ['guaq_profiles', 'guaq_daily', 'guaq_blobs']

const results = []

function line(label, status, ms, note) {
  const st = status === 0 ? '网络失败' : String(status)
  console.log(`  ${label.padEnd(38)} ${st.padStart(9)}  ${String(ms).padStart(6)}ms  ${note}`)
}

async function hit(label, url, init = {}, opt = {}) {
  const { accept = [], reachableOnly = false } = opt
  const t0 = Date.now()
  let status = 0
  let snippet = ''
  let err = ''
  try {
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS)
    const res = await fetch(url, { ...init, signal: ctl.signal })
    status = res.status
    const body = await res.text()
    // PostgREST 把分页信息放在 Content-Range，错误信息在 body
    const range = res.headers.get('content-range')
    snippet = `${range ? `[${range}] ` : ''}${body.replace(/\s+/g, ' ').slice(0, 140)}`
    clearTimeout(timer)
  } catch (e) {
    err = e?.name === 'AbortError' ? `超时 ${TIMEOUT_MS}ms` : e?.message || String(e)
  }
  const ms = Date.now() - t0
  const ok = reachableOnly ? status > 0 : accept.includes(status)
  results.push({ label, ok, status, ms, err, snippet })
  line(label, status, ms, err || snippet.slice(0, 58))
  return { ok, status, snippet, err }
}

function section(title) {
  console.log(`\n${title}`)
}

const JSON_HEADERS = { 'content-type': 'application/json' }

/** 三种可能的鉴权头：网关文档只写了 Bearer，但控制台给的 key 不一定能直接用 */
function authVariants(key) {
  return [
    ['Authorization: Bearer', { ...JSON_HEADERS, authorization: `Bearer ${key}` }],
    ['apikey', { ...JSON_HEADERS, apikey: key }],
    ['x-api-key', { ...JSON_HEADERS, 'x-api-key': key }],
  ]
}

async function main() {
  console.log('GUAQ 云后台连通性探测（PostgreSQL）')
  console.log('='.repeat(100))

  if (!ENV_ID) {
    console.log('\n缺少环境 ID。请在 .env.local 写：')
    console.log('  CLOUDBASE_ENV_ID=你的环境ID')
    console.log('  CLOUDBASE_API_KEY=你的API密钥')
    console.log('\n环境 ID 在云开发控制台「环境概览」页，形如 guaq-prod-1a2b3c4d；')
    console.log('截图里的 trial-creepy-rodent-... 是资源 ID，网关会返回 INVALID_ENV。')
    process.exit(1)
  }

  console.log(`环境 ID : ${ENV_ID}`)
  console.log(`网关    : ${HOST}`)
  console.log(`密钥    : ${API_KEY ? '已提供（仅本机使用）' : '未提供 → 只做可达性探测'}`)

  section('1) 网关可达性')
  await hit('网关根路径', `${HOST}/`, {}, { reachableOnly: true })
  await hit('PostgREST 根', `${RDB}/`, {}, { reachableOnly: true })

  section(`2) 鉴权方式（探测 ${TABLES[0]} 的读权限）`)
  let workingAuth = null
  if (API_KEY) {
    for (const [label, headers] of authVariants(API_KEY)) {
      const r = await hit(
        `鉴权 · ${label}`,
        `${RDB}/${TABLES[0]}?select=*&limit=1`,
        { headers },
        { accept: [200, 206, 404] },
      )
      if (r.ok && !workingAuth) {
        workingAuth = { label, headers }
        console.log('       ↑ 这种鉴权可用')
      }
    }
  } else {
    console.log('  跳过：未提供 API 密钥')
  }

  const headers = workingAuth?.headers ?? (API_KEY ? { ...JSON_HEADERS, authorization: `Bearer ${API_KEY}` } : JSON_HEADERS)

  section('3) 三张表是否已建、能否读到')
  for (const t of TABLES) {
    await hit(`读 ${t}`, `${RDB}/${t}?select=*&limit=1`, { headers }, { accept: [200, 206] })
  }

  section('4) 写入探测（失败通常意味着角色没写权限，免费环境常见）')
  if (API_KEY) {
    // 用 user_id 当主键：guaq_profiles 没有 username 列（账号由内置认证托管）
    const probeId = `__probe_${Date.now()}`
    const probeRow = { user_id: probeId, nickname: 'probe' }
    const w = await hit(
      `写 ${TABLES[0]}（临时行）`,
      `${RDB}/${TABLES[0]}`,
      {
        method: 'POST',
        headers: { ...headers, prefer: 'return=representation' },
        body: JSON.stringify(probeRow),
      },
      { accept: [200, 201] },
    )
    if (w.ok) {
      await hit(
        `删 ${TABLES[0]}（清理回滚）`,
        `${RDB}/${TABLES[0]}?user_id=eq.${encodeURIComponent(probeId)}`,
        { method: 'DELETE', headers },
        { accept: [200, 204] },
      )
      console.log('       ↑ 读写都通，表结构和权限可以直接用')
    }
  } else {
    console.log('  跳过：未提供 API 密钥')
  }

  section('5) 汇总')
  const responsive = results.filter((r) => r.status > 0)
  const fast = responsive.filter((r) => r.ms < 800)
  console.log(`  请求 ${results.length} 次｜拿到响应 ${responsive.length}｜<800ms ${fast.length}`)
  if (responsive.length) {
    const avg = Math.round(responsive.reduce((s, r) => s + r.ms, 0) / responsive.length)
    console.log(`  平均延迟 ${avg}ms`)
  }

  const invalidEnv = results.some((r) => r.snippet.includes('INVALID_ENV'))
  if (invalidEnv) {
    console.log('\n  ✗ 环境 ID 无效（INVALID_ENV）。截图里那串 trial-... 是资源 ID，')
    console.log('    请到控制台「环境概览」复制真正的环境 ID 再跑。')
    process.exit(2)
  }

  const missing = TABLES.filter((t) => {
    const r = results.find((x) => x.label === `读 ${t}`)
    return r && (r.status === 404 || r.snippet.includes('does not exist') || r.snippet.includes('PGRST'))
  })
  if (missing.length) {
    console.log(`\n  待建表：${missing.join(', ')}`)
    console.log('  在控制台「数据库 → SQL 编辑器」执行建表语句后重跑。')
  }
  if (!workingAuth && API_KEY) {
    console.log('\n  ✗ 三种鉴权头都没通过。请确认密钥是「环境 API 密钥」而不是腾讯云 SecretId/SecretKey；')
    console.log('    若仍失败，把本段完整输出发我，我改用 TC3 签名或换走云函数。')
  }
}

main().catch((e) => {
  console.error('探测脚本自身出错:', e)
  process.exit(1)
})
