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
// 模拟 localStorage 配额写满：置 true 后 setItem 抛异常（用于验证配额失败不连锁丢数据）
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
// 会话存储 mock：用于验证配额失败后的 sessionStorage 续接（reload / 切作用域）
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

const LS_STATS = 'guaq.stats'
// 可控的墙钟（performance.now）：用于模拟窗口隐藏后 timeupdate 被节流 60s 才来一拍
let perfMs = 0
Object.defineProperty(globalThis.performance, 'now', {
  value: () => perfMs,
  configurable: true,
  writable: true,
})
// 加 query 让每次 import 都是全新模块实例（compacted 标志是模块级的）
const S = await import(pathToFileURL(outfile).href + '?v=1')
// 模拟 reload 后的新模块实例（内存状态清空，localStorage / sessionStorage 保留）
const S2 = await import(pathToFileURL(outfile).href + '?v=2')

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
  console.log(
    `      体积 ${beforeLen} → ${afterLen} 字符（-${(((beforeLen - afterLen) / beforeLen) * 100).toFixed(1)}%）`,
  )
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
  S.trackPlay({
    key: 'netease:1',
    name: '晴天',
    artist: '周杰伦',
    duration: 269000,
    cover: COVER_A,
  })
  const store = JSON.parse(mem.get(LS_STATS))
  const todayKey = Object.keys(store.days).find((d) => d === D0)
  const todayMap = store.days[todayKey]
  // 三个字段：plays / starts / seconds。starts 是**业务字段**（点开次数），
  // 不是 name/cover 那种冗余身份副本，精简时必须留着。
  assert.deepEqual(Object.keys(todayMap['netease:1']).sort(), ['plays', 'seconds', 'starts'])
  // 起播只记「点开」，**不再立刻加一次播放次数**：能否算一次要等播放时长达标
  assert.equal(todayMap['netease:1'].plays, 3, '起播不应增加 plays')
  // 旧存档没有 starts，按 plays（历史点开即计数）补齐 3，本次点开 +1
  assert.equal(todayMap['netease:1'].starts, 4)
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
      total: {
        'netease:7': { key: 'netease:7', name: '无封面曲', artist: '某人', plays: 1, seconds: 30 },
      },
      hours: {},
    }),
  )
  const n = S.setCovers([{ key: 'netease:7', cover: COVER_B }])
  assert.equal(n, 1, 'setCovers 返回值不对')
  const store = JSON.parse(mem.get(LS_STATS))
  assert.equal(store.total['netease:7'].cover, COVER_B, 'total 没写上封面')
  assert.equal(store.days[D0]['netease:7'].cover, undefined, 'days 又被灌了 cover')
})

console.log('\n[5] 有效播放门槛（点开 ≠ 听过）')
// 门槛先按纯函数钉死：一半时长与 4 分钟取先到者，短歌按一半，缺时长按 30 秒兜底。
// 这组数字是日推画像的唯一入口，改它等于改推荐质量，必须有断言把守。
check('playThresholdSeconds：一半 / 4 分钟封顶 / 短歌 / 缺时长', () => {
  assert.equal(S.playThresholdSeconds(200), 100) // 3 分 20 秒 → 100 秒
  assert.equal(S.playThresholdSeconds(600), 240) // 10 分钟 → 封顶 4 分钟
  assert.equal(S.playThresholdSeconds(20), 10) // 短歌 → 播到一半
  assert.equal(S.playThresholdSeconds(undefined), 30)
  assert.equal(S.playThresholdSeconds(0), 30)
})
check('isValidPlay：差一秒都不算', () => {
  assert.equal(S.isValidPlay(99, 200), false)
  assert.equal(S.isValidPlay(100, 200), true)
  assert.equal(S.isValidPlay(0, 200), false)
})

// 从干净存档开始跑端到端，避免上面的合成数据干扰计数
mem.set(LS_STATS, JSON.stringify({ days: {}, total: {}, hours: {} }))

check('端到端：播到一半才计 1 次，同一段不重复计', () => {
  S.trackPlay({ key: 'netease:9', name: '测试曲', artist: '测试歌手', duration: 200 }, true)
  S.noteProgress('netease:9', 0)
  for (let t = 1; t < 99; t++) S.noteProgress('netease:9', t)
  let store = JSON.parse(mem.get(LS_STATS))
  assert.equal(store.days[D0]['netease:9'].plays, 0, '未达标就计次了')
  assert.equal(store.days[D0]['netease:9'].starts, 1, '点开次数没记')
  S.noteProgress('netease:9', 99.5)
  S.noteProgress('netease:9', 100.2)
  store = JSON.parse(mem.get(LS_STATS))
  assert.equal(store.days[D0]['netease:9'].plays, 1, '达标后没有计次')
  // 继续播到结尾：同一段只算一次，不能因为 timeupdate 多就多算
  for (let t = 101; t <= 198; t++) S.noteProgress('netease:9', t)
  store = JSON.parse(mem.get(LS_STATS))
  assert.equal(store.days[D0]['netease:9'].plays, 1, '同一段被重复计次')
})

check('端到端：拖进度条不算听（跳变不计入）', () => {
  S.stopTrack()
  S.trackPlay({ key: 'netease:10', name: '拖拽曲', artist: '测试歌手', duration: 200 }, true)
  S.noteProgress('netease:10', 0)
  // 直接跳到 150 秒：这是 seek，不是收听
  S.noteProgress('netease:10', 150)
  let store = JSON.parse(mem.get(LS_STATS))
  assert.equal(store.days[D0]['netease:10'].plays, 0, '拖动进度条被当成收听了')
  // 跳变之后基准必须对齐到新位置，否则下一拍算出负数、永远达不了标
  for (let t = 151; t <= 260; t++) S.noteProgress('netease:10', t)
  store = JSON.parse(mem.get(LS_STATS))
  assert.equal(store.days[D0]['netease:10'].plays, 1, 'seek 之后正常播放没能重新达标')
})

check('端到端：没达标的秒数照样记账（不丢历史）', () => {
  S.stopTrack()
  S.trackPlay({ key: 'netease:11', name: '半截曲', artist: '测试歌手', duration: 200 }, true)
  S.noteProgress('netease:11', 0)
  for (let t = 1; t <= 30; t++) S.noteProgress('netease:11', t)
  S.stopTrack()
  const store = JSON.parse(mem.get(LS_STATS))
  const d = store.days[D0]['netease:11']
  assert.equal(d.plays, 0, '未达标却计次')
  assert.ok(d.seconds >= 29.5 && d.seconds <= 31, `秒数没记上：${d.seconds}`)
})

console.log('\n[6] 云端日数据合并（登录后恢复听歌统计）')
const C_OVERLAP = '2026-12-01'
const C_LOCAL_ONLY = '2026-12-02'
const C_CLOUD_ONLY = '2026-12-03'
const hours = (pairs) => {
  const arr = new Array(24).fill(0)
  for (const [h, v] of pairs) arr[h] = v
  return arr
}
const localStore = {
  days: {
    [C_OVERLAP]: {
      'netease:1': { plays: 2, starts: 2, seconds: 120 },
      'netease:2': { plays: 1, starts: 1, seconds: 60 },
    },
    [C_LOCAL_ONLY]: {
      'netease:1': { plays: 1, starts: 1, seconds: 90 },
    },
  },
  total: {
    'netease:1': {
      key: 'netease:1',
      name: '晴天',
      artist: '周杰伦',
      plays: 3,
      starts: 3,
      seconds: 210,
    },
    'netease:2': {
      key: 'netease:2',
      name: '十年',
      artist: '陈奕迅',
      plays: 1,
      starts: 1,
      seconds: 60,
    },
  },
  hours: {
    [C_OVERLAP]: hours([
      [0, 100],
      [1, 50],
    ]),
    [C_LOCAL_ONLY]: hours([[8, 90]]),
  },
}
const localStoreJson = JSON.stringify(localStore)
mem.set(LS_STATS, localStoreJson)

const cloudRows = [
  // 重叠天：seconds/songs 比本地大，plays 比本地小，hours 桶 0 比本地小、桶 2 为新增
  {
    day: C_OVERLAP,
    seconds: 300,
    plays: 2,
    songs: 5,
    hours: hours([
      [0, 80],
      [2, 40],
    ]),
  },
  // 云端独有天
  {
    day: C_CLOUD_ONLY,
    seconds: 500,
    plays: 4,
    songs: 3,
    hours: hours([[10, 120]]),
  },
  // 脏行：应被忽略，不能污染本地
  { day: 'bad-day', seconds: 9999, plays: 99, songs: 9, hours: [] },
  { day: '2026-12-04', seconds: NaN, plays: -5, songs: 'x', hours: null },
]

const merge1 = S.mergeCloudDaily(cloudRows)

check('合并：返回 changed=true', () => {
  assert.equal(merge1.changed, true)
})
check('重叠天各指标取最大值（seconds/songs 取云端，plays 取本地）', () => {
  const rows = S.getAllDailyRows(10)
  const row = rows.find((r) => r.day === C_OVERLAP)
  assert.ok(row, '重叠天丢失')
  assert.equal(row.seconds, 300)
  assert.equal(row.plays, 3)
  assert.equal(row.songs, 5)
})
check('重叠天 hours 逐桶取最大（本地 100 保留，云端 40 补入）', () => {
  const store = JSON.parse(mem.get(LS_STATS))
  assert.equal(store.hours[C_OVERLAP][0], 100)
  assert.equal(store.hours[C_OVERLAP][1], 50)
  assert.equal(store.hours[C_OVERLAP][2], 40)
  const row = S.getAllDailyRows(10).find((r) => r.day === C_OVERLAP)
  assert.equal(row.hours[0], 100)
  assert.equal(row.hours[2], 40)
})
check('云端独有的天补入（getAllDailyRows 与统计报告都能看到）', () => {
  const row = S.getAllDailyRows(10).find((r) => r.day === C_CLOUD_ONLY)
  assert.ok(row, '云端独有天缺失')
  assert.equal(row.seconds, 500)
  assert.equal(row.plays, 4)
  assert.equal(row.songs, 3)
  assert.equal(row.hours[10], 120)
  const report = S.getStatsReport()
  assert.equal(report.digest.activeDays, 3)
  assert.equal(report.digest.firstDay, C_OVERLAP)
})
check('本地独有的天保留且数值不变', () => {
  const row = S.getAllDailyRows(10).find((r) => r.day === C_LOCAL_ONLY)
  assert.ok(row, '本地独有天丢失')
  assert.equal(row.seconds, 90)
  assert.equal(row.plays, 1)
  assert.equal(row.songs, 1)
  assert.equal(row.hours[8], 90)
})
check('本地逐曲 days/total 未被云端聚合改写（不伪造曲目）', () => {
  const store = JSON.parse(mem.get(LS_STATS))
  assert.deepEqual(store.days, localStore.days)
  assert.deepEqual(store.total, localStore.total)
  assert.equal(store.cloudDays, undefined, '旧字段 cloudDays 不应写入')
  assert.deepEqual(Object.keys(store.cloudBase).sort(), [C_OVERLAP, C_CLOUD_ONLY].sort())
  // 重叠天：本地 180/3/2，云端 300/2/5，24 桶之和 190 → 基线超出量 120/0/3
  assert.deepEqual(store.cloudBase[C_OVERLAP], { seconds: 120, plays: 0, songs: 3 })
  // 云端独有天：本地 0 → 基线即云端值
  assert.deepEqual(store.cloudBase[C_CLOUD_ONLY], { seconds: 500, plays: 4, songs: 3 })
})
check('汇总口径一致：累计不少于各日有效值之和，且未减少', () => {
  const report = S.getStatsReport()
  const rows = S.getAllDailyRows(10)
  const daySeconds = rows.reduce((s, r) => s + r.seconds, 0)
  const dayPlays = rows.reduce((s, r) => s + r.plays, 0)
  assert.equal(daySeconds, 890) // 300 + 90 + 500
  assert.equal(report.summary.totalSeconds, daySeconds)
  assert.equal(report.summary.totalPlayCount, dayPlays) // 3 + 1 + 4
  // 云端没有 starts，云端超出部分（含云端独有天）的点开次数用 plays 兜底
  assert.equal(report.summary.totalStartCount, dayPlays)
  assert.ok(report.summary.totalSeconds >= 270, '累计时长倒退了')
  assert.ok(report.summary.totalPlayCount >= 4, '累计次数倒退了')
  // 时段分布包含云端恢复的桶
  assert.equal(report.digest.hourly[0], 100)
  assert.equal(report.digest.hourly[2], 40)
  assert.equal(report.digest.hourly[10], 120)
})
check('幂等：重复合并结果一致，且第二次不写盘', () => {
  const before = mem.get(LS_STATS)
  const rowsBefore = S.getAllDailyRows(10)
  const merge2 = S.mergeCloudDaily(cloudRows)
  assert.equal(merge2.changed, false)
  assert.equal(mem.get(LS_STATS), before, '第二次合并不应改写存档')
  assert.deepEqual(S.getAllDailyRows(10), rowsBefore)
})
check('云端为空不破坏本地（不改存档、不写盘）', () => {
  const before = mem.get(LS_STATS)
  const r0 = S.mergeCloudDaily([])
  assert.equal(r0.changed, false)
  assert.equal(mem.get(LS_STATS), before)
  const rNull = S.mergeCloudDaily(null)
  assert.equal(rNull.changed, false)
  assert.equal(mem.get(LS_STATS), before)
  // 本地原有三天数据仍完整
  const rows = S.getAllDailyRows(10)
  assert.deepEqual(
    rows.map((r) => r.day),
    [C_OVERLAP, C_LOCAL_ONLY, C_CLOUD_ONLY],
  )
})
check('云端旧值更小不会把本地更大的值改小（只增不减）', () => {
  const rowsBefore = S.getAllDailyRows(10)
  const smallerRows = [
    { day: C_LOCAL_ONLY, seconds: 1, plays: 0, songs: 0, hours: [[8, 1]] },
    { day: C_OVERLAP, seconds: 1, plays: 0, songs: 0, hours: [[0, 1]] },
  ]
  S.mergeCloudDaily(smallerRows)
  // 可能只是记下更小的云端下限，但所有可见数值都不得变小
  assert.deepEqual(S.getAllDailyRows(10), rowsBefore)
  const store = JSON.parse(mem.get(LS_STATS))
  assert.equal(store.hours[C_LOCAL_ONLY][8], 90)
  assert.equal(store.hours[C_OVERLAP][0], 100)
  assert.equal(store.hours[C_OVERLAP][2], 40)
  // 再合并同一批更小的值必须幂等
  const again = S.mergeCloudDaily(smallerRows)
  assert.equal(again.changed, false)
})

console.log('\n[7] 恢复基线：新增累加 / 重复恢复幂等 / 累计只补一次')
const D_TODAY = dk(0)
const D_YESTERDAY = dk(1)
const D_BEFORE = dk(2)

// 本地今天已有 100s / 1 次 / 1 首；云端今天 300s / 3 次 / 4 首
mem.set(
  LS_STATS,
  JSON.stringify({
    days: { [D_TODAY]: { 'netease:1': { plays: 1, starts: 1, seconds: 100 } } },
    total: {
      'netease:1': {
        key: 'netease:1',
        name: '晴天',
        artist: '周杰伦',
        plays: 1,
        starts: 1,
        seconds: 100,
      },
    },
    hours: { [D_TODAY]: hours([[9, 100]]) },
  }),
)
const mergeToday = S.mergeCloudDaily([
  {
    day: D_TODAY,
    seconds: 300,
    plays: 3,
    songs: 4,
    hours: hours([
      [9, 100],
      [10, 80],
    ]),
  },
])
check('合并当时当日合计取三者最大值（本地 100 / 云端 300 / 桶和 180 → 300）', () => {
  assert.equal(mergeToday.changed, true)
  const row = S.getAllDailyRows(10).find((r) => r.day === D_TODAY)
  assert.ok(row)
  assert.equal(row.seconds, 300)
  assert.equal(row.plays, 3)
  assert.equal(row.songs, 4)
  const report = S.getStatsReport()
  assert.equal(report.summary.todaySeconds, 300)
  assert.equal(report.summary.todayPlayCount, 3)
  assert.equal(report.summary.todayStartCount, 3, '云端超出部分应用 plays 兜底点开次数')
  assert.equal(report.summary.totalSeconds, 300)
  assert.equal(report.summary.totalPlayCount, 3)
})

check('恢复后本机新增直接累加在基线之上（统计/上报/累计同步增长）', () => {
  S.stopTrack()
  S.trackPlay({ key: 'netease:2', name: '十年', artist: '陈奕迅', duration: 60 }, true)
  S.noteProgress('netease:2', 0)
  for (let t = 1; t <= 31; t++) S.noteProgress('netease:2', t)
  S.stopTrack()
  const row = S.getAllDailyRows(10).find((r) => r.day === D_TODAY)
  assert.ok(row)
  assert.equal(row.seconds, 331, '应为 云端基线 300 + 新增 31')
  assert.equal(row.plays, 4, '应为 云端基线 3 + 新增 1 次有效播放')
  assert.equal(row.songs, 5, '应为 云端基线 4 首 + 新增 1 首')
  const report = S.getStatsReport()
  assert.equal(report.summary.todaySeconds, 331)
  assert.equal(report.summary.todayPlayCount, 4)
  assert.equal(report.summary.todayStartCount, 4, '新增点开 1 次 + 云端 plays 兜底 3 次')
  assert.equal(report.summary.totalSeconds, 331)
  assert.equal(report.summary.totalPlayCount, 4)
  assert.equal(report.summary.totalStartCount, 4)
})

check('重复恢复同一批云端数据：幂等、不重复计数、不写盘', () => {
  const before = mem.get(LS_STATS)
  const rowsBefore = S.getAllDailyRows(10)
  const again = S.mergeCloudDaily([
    {
      day: D_TODAY,
      seconds: 300,
      plays: 3,
      songs: 4,
      hours: hours([
        [9, 100],
        [10, 80],
      ]),
    },
  ])
  assert.equal(again.changed, false, '重复恢复不应改写存档')
  assert.equal(mem.get(LS_STATS), before)
  assert.deepEqual(S.getAllDailyRows(10), rowsBefore)
  const report = S.getStatsReport()
  assert.equal(report.summary.totalSeconds, 331)
  assert.equal(report.summary.totalPlayCount, 4)
})

check('云端再次变大：只补差额，不重复叠加已计入的云端部分', () => {
  const res = S.mergeCloudDaily([
    {
      day: D_TODAY,
      seconds: 500,
      plays: 5,
      songs: 5,
      hours: hours([
        [9, 100],
        [10, 80],
        [11, 100],
      ]),
    },
  ])
  assert.equal(res.changed, true)
  const row = S.getAllDailyRows(10).find((r) => r.day === D_TODAY)
  assert.equal(row.seconds, 500, '合并当时应为 max(本地 131, 云端 500, 桶和 311) = 500')
  assert.equal(row.plays, 5)
  assert.equal(row.songs, 5)
  const report = S.getStatsReport()
  assert.equal(report.summary.totalSeconds, 500, '累计 = 本地 131 + 基线 369，不能变成 131+500')
  assert.equal(report.summary.totalPlayCount, 5)
  assert.equal(report.summary.totalStartCount, 5)
})

console.log('\n[8] hours 与 seconds 一致性 / starts 兜底')
check('云端桶和大于云端 seconds 时，当日 seconds 取桶和（避免桶和超过日总量）', () => {
  mem.set(LS_STATS, JSON.stringify({ days: {}, total: {}, hours: {} }))
  const r = S.mergeCloudDaily([
    {
      day: D_YESTERDAY,
      seconds: 100,
      plays: 2,
      songs: 1,
      hours: hours([
        [0, 80],
        [1, 80],
      ]),
    },
  ])
  assert.equal(r.changed, true)
  const row = S.getAllDailyRows(10).find((x) => x.day === D_YESTERDAY)
  assert.ok(row)
  assert.equal(row.seconds, 160, '桶和 160 > 云端 seconds 100，应取 160')
  assert.equal(row.hours[0], 80)
  assert.equal(row.hours[1], 80)
  const report = S.getStatsReport()
  const point = report.digest.daily.find((x) => x.day === D_YESTERDAY)
  assert.ok(point)
  assert.equal(point.seconds, 160)
  assert.equal(report.summary.totalSeconds, 160)
  assert.equal(report.summary.totalPlayCount, 2)
  assert.equal(report.summary.totalStartCount, 2, '云端独有天点开次数用 plays 兜底')
})

check('云端独有的今天：今日点开次数用 plays 兜底（不出现点开 0 次却有播放）', () => {
  mem.set(LS_STATS, JSON.stringify({ days: {}, total: {}, hours: {} }))
  S.mergeCloudDaily([{ day: D_TODAY, seconds: 60, plays: 3, songs: 2, hours: hours([[0, 60]]) }])
  const report = S.getStatsReport()
  assert.equal(report.summary.todayPlayCount, 3)
  assert.equal(report.summary.todayStartCount, 3)
  assert.equal(report.summary.todaySeconds, 60)
  assert.equal(report.summary.totalPlayCount, 3)
  assert.equal(report.summary.totalStartCount, 3)
})

console.log('\n[9] 旧版 cloudDays 存档迁移')
check('旧版绝对 cloudDays 读取时迁移为基线超出量并落盘（旧字段移除）', () => {
  const legacyStore = {
    days: { [D_BEFORE]: { 'netease:1': { plays: 1, starts: 1, seconds: 100 } } },
    total: {
      'netease:1': {
        key: 'netease:1',
        name: '晴天',
        artist: '周杰伦',
        plays: 1,
        starts: 1,
        seconds: 100,
      },
    },
    hours: { [D_BEFORE]: hours([[9, 100]]) },
    cloudDays: { [D_BEFORE]: { seconds: 250, plays: 3, songs: 2 } },
  }
  mem.set(LS_STATS, JSON.stringify(legacyStore))
  const row = S.getAllDailyRows(10).find((x) => x.day === D_BEFORE)
  assert.ok(row)
  assert.equal(row.seconds, 250)
  assert.equal(row.plays, 3)
  assert.equal(row.songs, 2)
  const stored = JSON.parse(mem.get(LS_STATS))
  assert.equal(stored.cloudDays, undefined, '迁移后应移除旧字段')
  assert.deepEqual(stored.cloudBase[D_BEFORE], { seconds: 150, plays: 2, songs: 1 })
  // 迁移后重复恢复同一批数据应幂等
  const again = S.mergeCloudDaily([
    { day: D_BEFORE, seconds: 250, plays: 3, songs: 2, hours: hours([[9, 100]]) },
  ])
  assert.equal(again.changed, false)
})

console.log('\n[10] 防丢：退出结算 / 损坏备份 / 配额内存兜底')
check('flushActiveTrack：未暂停直接关窗也不丢已听秒数，且不重复计', () => {
  S.stopTrack()
  mem.set(LS_STATS, JSON.stringify({ days: {}, total: {}, hours: {} }))
  S.trackPlay({ key: 'netease:20', name: '退出曲', artist: '歌手', duration: 200 }, true)
  S.noteProgress('netease:20', 0)
  for (let t = 1; t <= 20; t++) S.noteProgress('netease:20', t)
  // 还没暂停/切歌：此刻盘上秒数应为 0（旧实现关窗就会丢掉这 20 秒）
  let stored = JSON.parse(mem.get(LS_STATS))
  assert.equal(stored.days[D0]['netease:20'].seconds, 0)
  S.flushActiveTrack()
  stored = JSON.parse(mem.get(LS_STATS))
  assert.ok(
    stored.days[D0]['netease:20'].seconds >= 19.5 && stored.days[D0]['netease:20'].seconds <= 20.5,
    `flush 后秒数=${stored.days[D0]['netease:20'].seconds}`,
  )
  assert.equal(stored.days[D0]['netease:20'].plays, 0, '仅 flush 不应计有效播放')
  // 继续播到 40 秒再结束：总和 ≈ 39（1..20 共 20？起播基准 0→1..20 共 20；flush 后 21 重对齐，22..40 共 19）
  S.noteProgress('netease:20', 21)
  for (let t = 22; t <= 40; t++) S.noteProgress('netease:20', t)
  S.stopTrack()
  stored = JSON.parse(mem.get(LS_STATS))
  const sec = stored.days[D0]['netease:20'].seconds
  assert.ok(sec >= 38 && sec <= 41, `继续播放后总秒数=${sec}，不应重复/丢失`)
})

check('flush 后保留基准：后台 timeupdate 被节流 60s 也不吞秒数', () => {
  S.stopTrack()
  mem.set(LS_STATS, JSON.stringify({ days: {}, total: {}, hours: {} }))
  perfMs = 0
  S.trackPlay({ key: 'netease:25', name: '后台曲', artist: '歌手', duration: 300 }, true)
  S.noteProgress('netease:25', 0)
  for (let t = 1; t <= 20; t++) {
    perfMs += 1000
    S.noteProgress('netease:25', t)
  }
  // 窗口隐藏到托盘：visibilitychange 触发 flush
  S.flushActiveTrack()
  // 之后 Chromium 把 timeupdate 节流到 60s 才来一拍，位置正好推进 60s
  perfMs += 60000
  S.noteProgress('netease:25', 80)
  S.stopTrack()
  const stored = JSON.parse(mem.get(LS_STATS))
  const sec = stored.days[D0]['netease:25'].seconds
  assert.ok(sec >= 79.5 && sec <= 80.5, `后台 60 秒被吞了: seconds=${sec}`)
})

check('今日口径：刚点开还没结算的歌也计入点开次数 / 今日曲目', () => {
  S.stopTrack()
  mem.set(LS_STATS, JSON.stringify({ days: {}, total: {}, hours: {} }))
  perfMs = 0
  S.trackPlay({ key: 'netease:26', name: '刚点开', artist: '歌手', duration: 200 }, true)
  const report = S.getStatsReport()
  assert.equal(report.summary.todayStartCount, 1, '起播即记点开，不应被 seconds/plays 过滤掉')
  assert.equal(report.summary.todaySongCount, 1, '今日曲目数应包含刚点开的歌')
})

check('损坏存档：读取失败先备份原档，后续写入不会抹掉可恢复内容', () => {
  S.stopTrack()
  const broken = '{"days":{"' + D0 + '":' // 截断的 JSON
  mem.set(LS_STATS, broken)
  mem.delete('guaq.stats.corrupt')
  S.getStatsReport() // 触发 load()
  assert.equal(mem.get('guaq.stats.corrupt'), broken, '损坏原档没有备份')
  // 之后有新的写入：主 key 换成新存档，备份仍然是原来的损坏内容
  S.trackPlay({ key: 'netease:21', name: '新曲', artist: '歌手', duration: 200 }, true)
  assert.equal(mem.get('guaq.stats.corrupt'), broken, '备份被覆盖了')
  const stored = JSON.parse(mem.get(LS_STATS))
  assert.equal(stored.days[D0]['netease:21'].starts, 1)
})

check('配额写满：最新存档暂存内存，配额恢复后整份补写（不连锁丢整段会话）', () => {
  S.stopTrack()
  mem.set(LS_STATS, JSON.stringify({ days: {}, total: {}, hours: {} }))
  S.trackPlay({ key: 'netease:22', name: '配额曲', artist: '歌手', duration: 200 }, true)
  S.noteProgress('netease:22', 0)
  for (let t = 1; t <= 30; t++) S.noteProgress('netease:22', t)
  quotaFull = true
  try {
    S.stopTrack() // 写盘失败：应暂存内存
    const before = JSON.parse(mem.get(LS_STATS))
    // 起播记录（starts=1）在配额满之前已落盘；配额满期间的 30 秒不应写进去
    assert.equal(before.days[D0]['netease:22'].seconds, 0, 'mock 期间不应写进磁盘')
    // 配额仍满时再起一首：load 必须读到内存里那份（含 30 秒），而不是磁盘旧空档
    S.trackPlay({ key: 'netease:23', name: '配额曲2', artist: '歌手', duration: 200 }, true)
    S.noteProgress('netease:23', 0)
    for (let t = 1; t <= 5; t++) S.noteProgress('netease:23', t)
    S.stopTrack()
  } finally {
    quotaFull = false
  }
  // 配额恢复后再写一次：之前暂存的 30 秒与后续 5 秒都应整份落盘
  S.trackPlay({ key: 'netease:24', name: '配额曲3', artist: '歌手', duration: 200 }, true)
  const stored = JSON.parse(mem.get(LS_STATS))
  const s22 = stored.days[D0]['netease:22']
  const s23 = stored.days[D0]['netease:23']
  assert.ok(s22 && s22.seconds >= 29.5, `暂停暂存的 30 秒丢了: ${JSON.stringify(s22)}`)
  assert.ok(
    s23 && s23.seconds >= 4.5 && s23.seconds <= 5.5,
    `配额期间新增的 5 秒丢了: ${JSON.stringify(s23)}`,
  )
})

console.log('\n[11] 展示不截断 / 配额应急与 reload 续接')
check('topToday / topAll / 歌手榜完整返回，不做 slice 截断', () => {
  S.stopTrack()
  mem.clear()
  sess.clear()
  const dayMap = {}
  const total = {}
  for (let i = 0; i < 25; i++) {
    const key = `netease:${300 + i}`
    const seconds = 200 - i
    dayMap[key] = { plays: 1, starts: 1, seconds }
    total[key] = {
      key,
      name: `曲目${i}`,
      artist: `歌手${i}`,
      plays: 1,
      starts: 1,
      seconds,
      duration: 200000,
    }
  }
  mem.set(LS_STATS, JSON.stringify({ days: { [D0]: dayMap }, total, hours: {} }))
  const report = S.getStatsReport()
  assert.equal(report.summary.topToday.length, 25, '今日列表被截断')
  assert.equal(report.summary.topAll.length, 25, '总榜被截断')
  assert.equal(report.digest.artists.length, 25, '歌手榜被截断')
  assert.equal(report.digest.artists[0].name, '歌手0', '歌手榜排序被破坏')
})

check('配额写满：不删 .corrupt 损坏备份，优先释放可重建缓存后写入', () => {
  S.stopTrack()
  mem.clear()
  sess.clear()
  const corruptRaw = '{"days":{"broken'
  const favoritesRaw = '[{"id":1,"name":"收藏","artists":"歌手"}]'
  mem.set('guaq.stats.corrupt', corruptRaw)
  mem.set('guaq.daily.salt', 'old-salt')
  mem.set('guaq.daily.v2', '{"cached":true}')
  mem.set('guaq.favorites', favoritesRaw)
  mem.set(LS_STATS, JSON.stringify({ days: {}, total: {}, hours: {} }))
  S.trackPlay({ key: 'netease:31', name: '缓存曲', artist: '歌手', duration: 200 }, true)
  S.noteProgress('netease:31', 0)
  for (let t = 1; t <= 10; t++) S.noteProgress('netease:31', t)
  // 只让本次写统计主键失败一次：释放第一个缓存后的重试应立刻成功
  const origSet = globalThis.localStorage.setItem
  let failedOnce = false
  globalThis.localStorage.setItem = (k, v) => {
    if (!failedOnce && k === LS_STATS) {
      failedOnce = true
      throw new Error('QuotaExceededError (mock)')
    }
    return origSet(k, v)
  }
  try {
    S.stopTrack()
  } finally {
    globalThis.localStorage.setItem = origSet
  }
  assert.equal(mem.get('guaq.stats.corrupt'), corruptRaw, '.corrupt 不得被自动删除或覆盖')
  assert.equal(mem.get('guaq.daily.salt'), undefined, '应先清掉已弃用的旧盐键')
  assert.equal(mem.get('guaq.daily.v2'), '{"cached":true}', '写入成功后不应继续清其他缓存')
  assert.equal(mem.get('guaq.favorites'), favoritesRaw, '用户收藏不得被动到')
  const stored = JSON.parse(mem.get(LS_STATS))
  assert.ok(stored.days[D0]['netease:31'].seconds >= 9.5, '释放缓存后本次记录应落盘')
  assert.equal(sess.size, 0, '写盘成功后不应残留 sessionStorage 副本')
})

check('配额写满：unsaved 同步会话存储，reload 后接续并可补写（.corrupt 仍在）', () => {
  S.stopTrack()
  mem.clear()
  sess.clear()
  const corruptRaw = '{"days":{"broken'
  mem.set('guaq.stats.corrupt', corruptRaw)
  mem.set(LS_STATS, JSON.stringify({ days: {}, total: {}, hours: {} }))
  S.trackPlay({ key: 'netease:32', name: '续接曲', artist: '歌手', duration: 200 }, true)
  S.noteProgress('netease:32', 0)
  for (let t = 1; t <= 30; t++) S.noteProgress('netease:32', t)
  quotaFull = true
  try {
    S.stopTrack() // 写盘失败：内存 + sessionStorage 暂存
    const onDisk = JSON.parse(mem.get(LS_STATS))
    assert.equal(onDisk.days[D0]['netease:32'].seconds, 0, '配额满期间不应写进磁盘')
    assert.equal(mem.get('guaq.stats.corrupt'), corruptRaw, '写失败不得牺牲 .corrupt 备份')
    assert.equal(sess.size, 1, '配额失败应写入 sessionStorage 副本')
    // 模拟整页 reload：新模块实例内存为空，靠 sessionStorage 接续
    const report = S2.getStatsReport()
    assert.ok(
      report.summary.todaySeconds >= 29.5,
      `reload 后统计秒数丢了: todaySeconds=${report.summary.todaySeconds}`,
    )
  } finally {
    quotaFull = false
  }
  // 配额恢复后任意一次保存：sessionStorage 里的最新数据整份补写落盘
  S2.trackPlay({ key: 'netease:33', name: '补写曲', artist: '歌手', duration: 200 }, true)
  const stored = JSON.parse(mem.get(LS_STATS))
  assert.ok(stored.days[D0]['netease:32'].seconds >= 29.5, 'reload 接续后的 30 秒没补写')
  assert.equal(stored.days[D0]['netease:33'].starts, 1, '新记录应正常写入')
  assert.equal(sess.size, 0, '补写成功后 sessionStorage 副本应清理')
  assert.equal(mem.get('guaq.stats.corrupt'), corruptRaw, '.corrupt 备份应一直保留')
})

console.log('')
if (process.exitCode) {
  console.error(`✗ 有断言失败（通过 ${pass} 项）`)
} else {
  console.log(`✓ 全部 ${pass} 项通过`)
}

// 清理临时产物
await rm(dir, { recursive: true, force: true })
