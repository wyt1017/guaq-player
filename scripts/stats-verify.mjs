// 听歌统计存档（guaq.stats）精简逻辑自检（约 1 秒，零网络、零 DOM）。
//
//   node scripts/stats-verify.mjs     或    npm run stats:verify
//
// 为什么需要它：这次改动把 `days` 从「每条都存一份曲目身份」精简成「只存两个数字」，
// 曲目名/封面改由 `total` 补齐。这类回归**不会报错**，只会让数据悄悄变样：
//   · 少删了一条 → 用户历史真的没了（用户明确要求过「不可以删听歌历史」）
//   · 展示时补不到 → 统计页今日榜首、日推的「最近听过」全变成空白行
//   · dayHasPlay 依赖了 key 字段 → 连续天数/覆盖天数静默归零
// 所以用合成存档把每条约束量化成断言，而不是靠肉眼看界面。
//
// 实现方式：mock 一个 localStorage，用项目自带的 esbuild 把 playStats.ts 打成
// 临时 ESM 再 import，直接跑真实代码路径（不复制逻辑，避免测的和跑的不是同一份）。
import assert from 'node:assert/strict'
import { mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = process.cwd()
// 产物放项目内的 logs/：部分受限环境禁止写系统临时目录
const dir = path.join(root, 'logs', '.stats-verify')
const outfile = path.join(dir, 'playStats.mjs')
await mkdir(dir, { recursive: true })

await build({
  entryPoints: [path.join(root, 'src/lib/playStats.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile,
  logLevel: 'error',
})

// ── mock localStorage（模块内只在函数体里访问它，所以顺序不是最严格，仍先装好）
const mem = new Map()
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => {
    mem.set(k, String(v))
  },
  removeItem: (k) => {
    mem.delete(k)
  },
}

const LS_STATS = 'guaq.stats'
// 加 query 让每次 import 都是全新模块实例（compacted 标志是模块级的）
const S = await import(pathToFileURL(outfile).href + '?v=1')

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

/** 本地时区的 YYYY-MM-DD（offset=0 是今天，1 是昨天） */
const dk = (offset) => {
  const d = new Date()
  d.setHours(0, 0, 0, 0)
  d.setDate(d.getDate() - offset)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

const COVER_A = 'https://p1.music.126.net/aaa/cover.jpg?param=500y500'
const COVER_B = 'https://p2.music.126.net/bbb/cover.jpg?param=500y500'

const D0 = dk(0) // 今天
const D1 = dk(1) // 昨天
const D2 = dk(2) // 前天
const ORPHAN = 'netease:999' // 只存在于某天、total 里没有的孤儿记录

/** 旧格式存档：days 里每条都是完整 Entry（带 key/name/artist/cover/duration） */
function buildLegacyStore() {
  const full = (key, name, artist, plays, seconds, duration, cover) => ({
    key,
    name,
    artist,
    plays,
    seconds,
    duration,
    cover,
  })
  return {
    days: {
      [D2]: {
        'netease:1': full('netease:1', '晴天', '周杰伦', 2, 420, 269000, COVER_A),
        'netease:2': full('netease:2', '十年', '陈奕迅', 1, 210, 210000, COVER_B),
      },
      [D1]: {
        'netease:1': full('netease:1', '晴天', '周杰伦', 1, 200, 269000, COVER_A),
      },
      [D0]: {
        'netease:1': full('netease:1', '晴天', '周杰伦', 3, 600, 269000, COVER_A),
        'netease:2': full('netease:2', '十年', '陈奕迅', 2, 400, 210000, COVER_B),
        // 孤儿：total 里没有它。精简必须原样保留（宁可多占空间也不丢身份）
        [ORPHAN]: full(ORPHAN, '孤儿曲', '佚名', 1, 60, 60000, COVER_A),
      },
    },
    total: {
      'netease:1': full('netease:1', '晴天', '周杰伦', 6, 1220, 269000, COVER_A),
      'netease:2': full('netease:2', '十年', '陈奕迅', 3, 610, 210000, COVER_B),
    },
    hours: {
      [D0]: new Array(24).fill(0).map((_, h) => (h === 9 ? 600 : 0)),
      [D1]: new Array(24).fill(0).map((_, h) => (h === 21 ? 200 : 0)),
    },
  }
}

const legacy = buildLegacyStore()
const legacyJson = JSON.stringify(legacy)
mem.set(LS_STATS, legacyJson)

// 深拷贝一份「精简前」的快照用于逐字段比对
const before = JSON.parse(legacyJson)

// 触发精简（getStatsReport 首次调用会跑 compactDays）
const report = S.getStatsReport()
const after = JSON.parse(mem.get(LS_STATS))

console.log('\n[1] 精简是否生效')
check('days 条目已剥离 name/artist/cover/duration/key，只剩 plays+seconds', () => {
  for (const [day, map] of Object.entries(after.days)) {
    for (const [key, e] of Object.entries(map)) {
      // total 里查不到的孤儿记录**按设计保留原样**（见 [2] 最后一条），跳过
      if (!after.total[key]) continue
      assert.deepEqual(
        Object.keys(e).sort(),
        ['plays', 'seconds'],
        `${day}/${key} 仍有冗余字段: ${Object.keys(e).join(',')}`,
      )
    }
  }
})
check('存档体积确实下降', () => {
  const beforeLen = legacyJson.length
  const afterLen = JSON.stringify(after).length
  assert.ok(afterLen < beforeLen, `未下降：${beforeLen} → ${afterLen}`)
  console.log(`      体积 ${beforeLen} → ${afterLen} 字符（-${(((beforeLen - afterLen) / beforeLen) * 100).toFixed(1)}%）`)
})

console.log('\n[2] 是否误删了记录（用户硬约束）')
check('日期数量不变', () => {
  assert.deepEqual(Object.keys(after.days).sort(), Object.keys(before.days).sort())
})
check('每天的曲目数量与主键集合完全不变', () => {
  for (const day of Object.keys(before.days)) {
    assert.deepEqual(
      Object.keys(after.days[day]).sort(),
      Object.keys(before.days[day]).sort(),
      `${day} 的曲目集合发生变化`,
    )
  }
})
check('每条记录的 plays / seconds 逐条不变', () => {
  for (const [day, map] of Object.entries(before.days)) {
    for (const [key, e] of Object.entries(map)) {
      assert.equal(after.days[day][key].plays, e.plays, `${day}/${key} plays 变了`)
      assert.equal(after.days[day][key].seconds, e.seconds, `${day}/${key} seconds 变了`)
    }
  }
})
check('total 完全未动（含 plays/seconds/cover/duration）', () => {
  assert.deepEqual(after.total, before.total)
})
check('hours 完全未动', () => {
  assert.deepEqual(after.hours, before.hours)
})
check('total 里查不到的孤儿记录被原样保留（不冒丢身份的风险）', () => {
  const orphan = after.days[D0][ORPHAN]
  assert.ok(orphan, '孤儿记录被删了')
  assert.equal(orphan.name, '孤儿曲', '孤儿记录的身份字段被剥掉了')
  assert.equal(orphan.plays, 1)
  assert.equal(orphan.seconds, 60)
})

console.log('\n[3] 精简后展示是否退化（身份要从 total 补回来）')
check('summarize：今日次数/秒数与旧口径一致', () => {
  const s = report.summary
  const legacyToday = before.days[D0]
  const plays = Object.values(legacyToday).reduce((a, e) => a + e.plays, 0)
  const seconds = Object.values(legacyToday).reduce((a, e) => a + e.seconds, 0)
  assert.equal(s.todayPlayCount, plays)
  assert.equal(s.todaySeconds, seconds)
})
check('summarize：今日榜首仍带曲名与封面（不是空白行）', () => {
  const top = report.summary.todaySong
  assert.ok(top, '今日榜首为空')
  assert.equal(top.name, '晴天')
  assert.equal(top.artist, '周杰伦')
  assert.equal(top.cover, COVER_A)
  assert.equal(top.duration, 269000)
})
check('summarize：累计口径与 total 一致', () => {
  assert.equal(report.summary.totalPlayCount, 9) // 6 + 3
  assert.equal(report.summary.totalSeconds, 1830) // 1220 + 610
})
check('digest：连续天数与覆盖天数没有因为精简归零', () => {
  // 今天/昨天/前天都有记录 → 连续 3 天
  assert.equal(report.digest.streakDays, 3, `streakDays=${report.digest.streakDays}`)
  assert.equal(report.digest.activeDays, 3, `activeDays=${report.digest.activeDays}`)
})
check('digest：趋势图每天的 plays/seconds 之和正确', () => {
  const today = report.digest.daily.find((d) => d.day === D0)
  assert.ok(today, '今天的趋势点缺失')
  assert.equal(today.plays, 6) // 3 + 2 + 1（含孤儿）
  assert.equal(today.seconds, 1060) // 600 + 400 + 60
})
check('statsWindow(3)：近 3 天曲目能补齐曲名/封面（日推依赖它）', () => {
  const w = S.statsWindow(3)
  assert.equal(w.recent.length, 3, `recent 长度 ${w.recent.length}`)
  const first = w.recent.find((e) => e.key === 'netease:1')
  assert.ok(first, 'netease:1 不在窗口内')
  assert.equal(first.name, '晴天')
  assert.equal(first.cover, COVER_A)
  // 窗口内 plays 应累加：今天 3 + 昨天 1 + 前天 2
  assert.equal(first.plays, 6, `netease:1 窗口内 plays=${first.plays}`)
})
check('listMissingCovers：不会把已有封面的曲目当成缺口', () => {
  // total 里两首都有 cover，孤儿不在 total → 缺口为 0
  assert.equal(S.listMissingCovers(24).length, 0)
})

console.log('\n[4] 幂等性与新写入格式')
const afterFirst = mem.get(LS_STATS)
S.getStatsReport()
check('重复取报表不会反复写盘（无变化即不 save）', () => {
  assert.equal(mem.get(LS_STATS), afterFirst, '存档被重复改写')
})
check('新播放写入的天记录也是精简格式（不会把冗余写回去）', () => {
  S.trackPlay({ key: 'netease:1', name: '晴天', artist: '周杰伦', duration: 269000, cover: COVER_A })
  const store = JSON.parse(mem.get(LS_STATS))
  const todayKey = Object.keys(store.days).find((d) => d === D0)
  const todayMap = store.days[todayKey]
  // 注意：今天是 D0，上面已有记录，本次会覆盖成 {plays+1, seconds}
  assert.deepEqual(Object.keys(todayMap['netease:1']).sort(), ['plays', 'seconds'])
  assert.equal(todayMap['netease:1'].plays, 4) // 之前 3
})
check('新播放后 total 仍保留完整身份（供 hydrate 兜底）', () => {
  const store = JSON.parse(mem.get(LS_STATS))
  assert.equal(store.total['netease:1'].name, '晴天')
  assert.equal(store.total['netease:1'].cover, COVER_A)
})
check('setCovers 只写 total，不再往每天灌一份 cover', () => {
  mem.set(
    LS_STATS,
    JSON.stringify({
      days: { [D0]: { 'netease:7': { plays: 1, seconds: 30 } } },
      total: { 'netease:7': { key: 'netease:7', name: '无封面曲', artist: '某人', plays: 1, seconds: 30 } },
      hours: {},
    }),
  )
  const n = S.setCovers([{ key: 'netease:7', cover: COVER_B }])
  assert.equal(n, 1, 'setCovers 返回值不对')
  const store = JSON.parse(mem.get(LS_STATS))
  assert.equal(store.total['netease:7'].cover, COVER_B, 'total 没写上封面')
  assert.equal(store.days[D0]['netease:7'].cover, undefined, 'days 又被灌了 cover')
})

console.log('')
if (process.exitCode) {
  console.error(`✗ 有断言失败（通过 ${pass} 项）`)
} else {
  console.log(`✓ 全部 ${pass} 项通过`)
}

// 清理临时产物
await rm(dir, { recursive: true, force: true })
