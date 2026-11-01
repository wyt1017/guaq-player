#!/usr/bin/env node
/**
 * GUAQ 账号体系全链路验证
 *
 * 验证顺序（任何一步失败都会停下并打印原始响应）：
 *   1. 发邮箱验证码          POST /auth/v1/verification
 *   2. 校验验证码换 token     POST /auth/v1/verification/verify
 *   3. 注册（邮箱已验证）      POST /auth/v1/signup
 *   4. 用户名密码登录          POST /auth/v1/signin
 *   5. 用用户 token 写自己一行  POST /v1/rdb/rest/guaq_profiles
 *   6. RLS 隔离验证          API Key 插一条别人的行，再用用户 token 读全表，
 *                            只该看见自己那条 → 证明墙是真的
 *
 * 为什么第 6 步必须用「两条不同 user_id 的数据」：
 * 表里只有自己一行时，「只能看见自己」和「能看见全部」的结果都是 1 行，无法区分。
 * 很多项目的 RLS 配错就是这么漏过去的 —— 上线后才被人读到别人的数据。
 *
 * 用法：node scripts/cloud-auth-test.mjs
 * 密码只存在本机终端输入，不落盘、不打印。
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline/promises'
import { stdin, stdout } from 'node:process'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

function readEnv() {
  const p = join(ROOT, '.env.local')
  if (!existsSync(p)) return {}
  const out = {}
  for (const raw of readFileSync(p, 'utf8').split(/\r?\n/)) {
    const s = raw.trim()
    if (!s || s.startsWith('#')) continue
    const i = s.indexOf('=')
    if (i > 0) out[s.slice(0, i).trim()] = s.slice(i + 1).trim()
  }
  return out
}

const env = readEnv()
const ENV_ID = env.CLOUDBASE_ENV_ID
const API_KEY = env.CLOUDBASE_API_KEY
if (!ENV_ID) {
  console.error('缺少 CLOUDBASE_ENV_ID，先跑 scripts/cloud-probe.mjs 配好 .env.local')
  process.exit(1)
}

const HOST = `https://${ENV_ID}.api.tcloudbasegateway.com`
const RDB = `${HOST}/v1/rdb/rest`
const rl = createInterface({ input: stdin, output: stdout })

function step(n, title) {
  console.log(`\n[${n}/6] ${title}`)
}

function brief(text) {
  return text.replace(/\s+/g, ' ').slice(0, 220)
}

async function post(path, body, headers = {}) {
  const res = await fetch(`${HOST}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
  const text = await res.text()
  let json = null
  try {
    json = JSON.parse(text)
  } catch {
    /* 非 JSON 响应，交给调用方打印原文 */
  }
  return { status: res.status, json, text }
}

async function main() {
  console.log('GUAQ 账号体系全链路验证')
  console.log('='.repeat(88))
  console.log(`环境：${ENV_ID}`)
  console.log('提示：下面输入的内容只发往你的云开发环境，不经过任何第三方。')

  // ── 1. 发验证码 ──
  step(1, '发送邮箱验证码')
  const email = (await rl.question('  注册用邮箱：')).trim()
  if (!email.includes('@')) {
    console.error('  邮箱格式不对')
    process.exit(1)
  }
  const sent = await post('/auth/v1/verification', { email, target: 'ANY' })
  if (sent.status !== 200 || !sent.json?.verification_id) {
    console.error(`  失败 ${sent.status}: ${brief(sent.text)}`)
    console.error('  常见原因：发件人未配置 / 该邮箱 60 秒内已发过 / 同 IP 每小时超 10 次')
    process.exit(1)
  }
  const verificationId = sent.json.verification_id
  // is_user 有的版本返回、有的不返回，不要直接拼进文案否则会打印 undefined
  const existsTip =
    sent.json.is_user === true
      ? '该邮箱已注册过，注册会失败，可直接走登录'
      : sent.json.is_user === false
        ? '该邮箱未注册，走注册流程'
        : '未返回 is_user'
  console.log(`  已发送（${existsTip}），有效期 ${sent.json.expires_in}s`)
  if (sent.json.is_user) {
    console.log('  注意：这个邮箱已注册过，第 3 步的注册会失败；可直接跳到登录。')
  }

  // ── 2. 校验验证码 ──
  step(2, '校验验证码')
  const code = (await rl.question('  邮件里的 6 位验证码：')).trim()
  const verified = await post('/auth/v1/verification/verify', {
    verification_id: verificationId,
    verification_code: code,
  })
  if (verified.status !== 200 || !verified.json?.verification_token) {
    console.error(`  失败 ${verified.status}: ${brief(verified.text)}`)
    process.exit(1)
  }
  const verificationToken = verified.json.verification_token
  console.log('  校验通过，已拿到 verification_token')

  // ── 3. 注册 ──
  step(3, '注册账号（用户名 + 密码，仅这一次绑定邮箱）')
  // 用户名的真实规则来自平台报错，比文档写的严格：
  //   ^[a-z][0-9a-z_-]{5,24}$  → 小写字母开头 + 5~24 位，也就是总长 6~25
  // 必须在这里先校验，否则会白烧一个验证码（token 一次性）
  const USERNAME_RE = /^[a-z][0-9a-z_-]{5,24}$/
  let username = ''
  for (;;) {
    username = (await rl.question('  用户名（小写字母开头，共 6-25 位，可用 a-z 0-9 _ -）：')).trim()
    if (USERNAME_RE.test(username)) break
    console.log('    不符合平台规则 ^[a-z][0-9a-z_-]{5,24}$：至少 6 位、必须小写字母开头、不能有空格或中文')
  }
  let password = ''
  for (;;) {
    password = (await rl.question('  密码（8-32 位，需同时含字母和数字）：')).trim()
    if (password.length >= 8 && password.length <= 32 && /[a-zA-Z]/.test(password) && /\d/.test(password)) {
      break
    }
    console.log('    密码需 8-32 位，且同时包含字母和数字')
  }
  const signup = await post('/auth/v1/signup', {
    email,
    verification_token: verificationToken,
    username,
    password,
  })
  let accessToken = signup.json?.access_token
  if (signup.status !== 200 || !accessToken) {
    console.error(`  失败 ${signup.status}: ${brief(signup.text)}`)
    console.error('  如果提示用户已存在，说明第 1 步的 is_user 是 true，改用已有账号登录即可。')
    process.exit(1)
  }
  const uid = signup.json.sub
  console.log(`  注册成功，uid=${uid}`)

  // ── 4. 用户名密码登录（验证「以后不再发邮件」）──
  step(4, '用户名密码登录')
  const signin = await post('/auth/v1/signin', { username, password })
  if (signin.status !== 200 || !signin.json?.access_token) {
    console.error(`  失败 ${signin.status}: ${brief(signin.text)}`)
    process.exit(1)
  }
  accessToken = signin.json.access_token
  console.log(`  登录成功，token 有效期 ${signin.json.expires_in}s，sub=${signin.json.sub}`)

  const userAuth = { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' }
  const keyAuth = { authorization: `Bearer ${API_KEY}`, 'content-type': 'application/json' }

  // ── 5. 用用户身份写自己一行 ──
  step(5, '用用户 token 写入 guaq_profiles')
  const upsert = await fetch(`${RDB}/guaq_profiles`, {
    method: 'POST',
    headers: { ...userAuth, prefer: 'resolution=merge-duplicates,return=representation' },
    body: JSON.stringify({ user_id: uid, nickname: 'guaq-test' }),
  })
  const upsertText = await upsert.text()
  if (upsert.status >= 300) {
    console.error(`  失败 ${upsert.status}: ${brief(upsertText)}`)
    console.error('  常见原因：RLS 策略未执行（with check 拦住了写入），或 user_id 与 JWT sub 不一致。')
    process.exit(1)
  }
  console.log(`  写入成功 ${upsert.status}: ${brief(upsertText)}`)

  // ── 6. RLS 隔离验证 ──
  step(6, 'RLS 隔离验证')
  const otherId = `__other_${Date.now()}`
  const seed = await fetch(`${RDB}/guaq_profiles`, {
    method: 'POST',
    headers: { ...keyAuth, prefer: 'return=representation' },
    body: JSON.stringify({ user_id: otherId, nickname: 'should-be-invisible' }),
  })
  if (seed.status >= 300) {
    console.error(`  用 API Key 插对照行失败 ${seed.status}: ${brief(await seed.text())}`)
    process.exit(1)
  }

  const asUser = await fetch(`${RDB}/guaq_profiles?select=user_id,nickname`, { headers: userAuth })
  const rows = await asUser.json().catch(() => null)
  const list = Array.isArray(rows) ? rows : []
  const seesOther = list.some((r) => r.user_id === otherId)
  const seesSelf = list.some((r) => r.user_id === uid)

  console.log(`  用户 token 读全表 → ${list.length} 行：${list.map((r) => r.user_id).join(', ') || '(空)'}`)
  if (seesOther) {
    console.log('  ✗ RLS 未生效：普通用户读到了别人的行')
    console.log('    → 回控制台执行 docs/cloud-schema.sql 的第二段（RLS），确认没有报错')
  } else if (!seesSelf) {
    console.log('  ✗ 连自己那行都读不到：策略可能写成了 auth.uid() = user_id 但类型不匹配')
    console.log('    → 策略里的 user_id 比较要加 ::text，见 docs/cloud-schema.sql 注释')
  } else {
    console.log('  ✓ RLS 生效：只看得见自己那行，别人的行不可见')
  }

  await fetch(`${RDB}/guaq_profiles?user_id=eq.${encodeURIComponent(otherId)}`, {
    method: 'DELETE',
    headers: keyAuth,
  })
  console.log('  对照行已清理')

  console.log('\n' + '='.repeat(88))
  console.log(seesSelf && !seesOther ? '结论：账号体系与数据隔离都正常，可以进入客户端接入。' : '结论：存在阻塞项，见上方 ✗ 提示。')
  console.log(`记住这组登录信息：用户名 ${username}（密码只有你知道）`)
}

try {
  await main()
} finally {
  rl.close()
}
