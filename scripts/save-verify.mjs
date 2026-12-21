// 收藏/歌单/队列/音量 写盘失败不再静默丢失（数据丢失审计 R-04）自检。
//
//   node scripts/save-verify.mjs     或   npm run save:verify
//
// 零网络、零真实用户数据：mock localStorage / sessionStorage，用 esbuild 把
// src/hooks/player/persistence.ts 打成临时 ESM 后直接跑真实代码路径。
import assert from 'node:assert/strict'
import { mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = process.cwd()
// 产物放项目内的 logs/（与其它 verify 脚本一致；结束后删除）
const dir = path.join(root, 'logs', '.save-verify')
const outfile = path.join(dir, 'persistence.mjs')
await mkdir(dir, { recursive: true })

await build({
  entryPoints: [path.join(root, 'src/hooks/player/persistence.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile,
  logLevel: 'error',
})

const mem = new Map()
let quotaFull = false
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => {
    if (quotaFull) throw new Error('QuotaExceededError (mock)')
    mem.set(k, String(v))
  },
  removeItem: (k) => {
    mem.delete(k)
  },
}
const sess = new Map()
globalThis.sessionStorage = {
  getItem: (k) => (sess.has(k) ? sess.get(k) : null),
  setItem: (k, v) => {
    sess.set(k, String(v))
  },
  removeItem: (k) => {
    sess.delete(k)
  },
}

const S = await import(pathToFileURL(outfile).href + '?v=1')
const S2 = await import(pathToFileURL(outfile).href + '?v=2')

const song = (id, name = `歌${id}`) => ({
  id,
  name,
  artists: `歌手${id}`,
  album: '专辑',
  duration: 200000,
  cover: '',
  source: 'netease',
})

const LS_FAVORITES = 'guaq.favorites'
const LS_PLAYLISTS = 'guaq.playlists'
const LS_QUEUE = 'guaq.queue'
const PENDING_PREFIX = 'guaq.save.unsaved:'

let pass = 0
const check = (name, fn) => {
  try {
    fn()
    pass++
    console.log(`  ok  ${name}`)
  } catch (e) {
    console.error(`FAIL  ${name}`)
    console.error(String(e).split('\n').slice(0, 8).join('\n'))
    process.exitCode = 1
  }
}

console.log('\n[1] 正常写入与失败暂存 / 重试')
check('正常写入返回 true，无失败提示', () => {
  mem.clear()
  sess.clear()
  assert.equal(S.saveFavorites([song(1)]), true)
  assert.equal(mem.get(LS_FAVORITES), JSON.stringify([song(1)]))
  assert.equal(S.getSaveIssues().length, 0)
})

check('配额失败：返回 false、保留旧档、暴露提示并暂存会话；恢复后整份补写', () => {
  mem.clear()
  sess.clear()
  S.flushPendingSaves()
  mem.set(LS_FAVORITES, JSON.stringify([song(1)]))
  mem.set('guaq.stats', '{"days":{},"total":{},"hours":{}}')
  let notified = 0
  const off = S.subscribeSaveIssues(() => notified++)
  quotaFull = true
  try {
    assert.equal(S.saveFavorites([song(1), song(2)]), false)
  } finally {
    quotaFull = false
  }
  // 旧值原样保留，其它用户资产未被删除
  assert.equal(mem.get(LS_FAVORITES), JSON.stringify([song(1)]), '失败不得覆盖旧档')
  assert.equal(mem.get('guaq.stats'), '{"days":{},"total":{},"hours":{}}')
  const issues = S.getSaveIssues()
  assert.equal(issues.length, 1)
  assert.equal(issues[0].label, '收藏')
  assert.ok(notified >= 1, '订阅方应收到状态变化')
  assert.ok(sess.has(PENDING_PREFIX + LS_FAVORITES), '应写入 sessionStorage 待写副本')
  assert.equal(S.flushPendingSaves(), true)
  assert.equal(mem.get(LS_FAVORITES), JSON.stringify([song(1), song(2)]), '重试应补写最新值')
  assert.equal(S.getSaveIssues().length, 0, '写成功后提示应清空')
  assert.equal(sess.has(PENDING_PREFIX + LS_FAVORITES), false, '写成功后会话副本应删除')
  off()
})

console.log('\n[2] 配额应急只释放可重建缓存')
check('第一次写失败后优先释放缓存，成功后保留其余缓存与用户数据', () => {
  mem.clear()
  sess.clear()
  S.flushPendingSaves()
  mem.set('guaq.daily.lists', '{"toplists":true}')
  mem.set('guaq.daily.v2', '{"daily":true}')
  mem.set('guaq.daily.dislikes', '["keep-me"]')
  const origSet = globalThis.localStorage.setItem
  let failedOnce = false
  globalThis.localStorage.setItem = (k, v) => {
    if (!failedOnce && k === LS_FAVORITES) {
      failedOnce = true
      throw new Error('QuotaExceededError (mock)')
    }
    return origSet(k, v)
  }
  let ok = false
  try {
    ok = S.saveFavorites([song(1)])
  } finally {
    globalThis.localStorage.setItem = origSet
  }
  assert.equal(ok, true)
  assert.equal(mem.get('guaq.daily.lists'), undefined, '应释放排在前面的榜单缓存')
  assert.equal(mem.get('guaq.daily.v2'), '{"daily":true}', '写入成功后不应继续清缓存')
  assert.equal(mem.get('guaq.daily.dislikes'), '["keep-me"]', '负反馈是用户数据，不得释放')
  assert.equal(S.getSaveIssues().length, 0)
})

console.log('\n[3] 多资产 pending 与同 key 覆盖')
check('队列/歌单/音量同时失败都进 pending，同 key 只保留最新值，重试全部补写', () => {
  mem.clear()
  sess.clear()
  S.flushPendingSaves()
  quotaFull = true
  try {
    assert.equal(S.saveQueue([song(1)]), false)
    assert.equal(S.savePlaylists([{ id: 'p1', name: '歌单', songs: [song(1)] }]), false)
    assert.equal(S.saveVolume(0.3), false)
    // 队列再次变更：pending 必须是最后一版
    assert.equal(S.saveQueue([song(2), song(3)]), false)
  } finally {
    quotaFull = false
  }
  const labels = S.getSaveIssues()
    .map((i) => i.label)
    .sort()
  assert.deepEqual(labels, ['播放队列', '歌单', '音量'].sort())
  assert.equal(S.flushPendingSaves(), true)
  assert.deepEqual(JSON.parse(mem.get(LS_QUEUE)), [song(2), song(3)])
  assert.equal(JSON.parse(mem.get(LS_PLAYLISTS))[0].id, 'p1')
  assert.equal(mem.get('guaq.volume'), '0.3')
  assert.equal(S.getSaveIssues().length, 0)
  assert.equal(sess.size, 0)
})

console.log('\n[4] reload 后会话语料接续')
check('写失败后 reload（新模块实例）先读到最新值，配额恢复后补写', () => {
  mem.clear()
  sess.clear()
  S.flushPendingSaves()
  mem.set(LS_FAVORITES, JSON.stringify([song(1)]))
  quotaFull = true
  try {
    assert.equal(S.saveFavorites([song(1), song(2)]), false)
    // 刷新后内存 pending 清空，只剩 sessionStorage 副本
    const loaded = S2.loadFavorites()
    assert.deepEqual(loaded, [song(1), song(2)], 'reload 后应返回最新收藏而非旧档')
    assert.equal(mem.get(LS_FAVORITES), JSON.stringify([song(1)]), '配额仍满时磁盘旧档保持不变')
    assert.equal(S2.getSaveIssues().length, 1, 'reload 后仍应提示未落盘')
  } finally {
    quotaFull = false
  }
  assert.equal(S2.flushPendingSaves(), true)
  assert.equal(mem.get(LS_FAVORITES), JSON.stringify([song(1), song(2)]))
  assert.equal(S2.getSaveIssues().length, 0)
  assert.equal(sess.size, 0)
})

console.log('\n[5] 损坏备份与损坏主档')
check('主档解析失败先写 .corrupt；配额不足时释放缓存保住备份', () => {
  mem.clear()
  sess.clear()
  S.flushPendingSaves()
  const broken = '[{"id":1,"name":'
  mem.set(LS_FAVORITES, broken)
  mem.set('guaq.daily.salt', 'legacy')
  const origSet = globalThis.localStorage.setItem
  let failedOnce = false
  globalThis.localStorage.setItem = (k, v) => {
    if (!failedOnce && k === LS_FAVORITES + '.corrupt') {
      failedOnce = true
      throw new Error('QuotaExceededError (mock)')
    }
    return origSet(k, v)
  }
  let loaded
  try {
    loaded = S.loadFavorites()
  } finally {
    globalThis.localStorage.setItem = origSet
  }
  assert.deepEqual(loaded, [], '损坏主档回退空数组')
  assert.equal(mem.get(LS_FAVORITES + '.corrupt'), broken, '损坏原档必须备份成功')
  assert.equal(mem.get(LS_FAVORITES), broken, '主档在下次保存前不应被覆盖')
  assert.equal(mem.get('guaq.daily.salt'), undefined, '为写 .corrupt 释放了旧盐缓存')
})

console.log('')
if (process.exitCode) {
  console.error(`✗ 有断言失败（通过 ${pass} 项）`)
} else {
  console.log(`✓ 全部 ${pass} 项通过`)
}
await rm(dir, { recursive: true, force: true })
