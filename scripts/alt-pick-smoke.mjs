// 「同名重搜」甄别逻辑的离线回归：喂真实上游数据，断言伴奏/翻唱不会当选。
//
// 为什么需要它：这条 lane 的失效方式是**静默播错歌**——代码跑通、体检通过（伴奏版
// 时长与原曲几乎一致，字节数比值正常），只是用户听到的是纯伴奏或别人的翻唱。
// 类型检查和 lint 完全覆盖不到，只能拿真实数据断言「谁会被选中」。
//
// 用法：node scripts/alt-pick-smoke.mjs
//      node scripts/alt-pick-smoke.mjs --dump  额外打印真实数据的判定明细
import { build } from 'esbuild'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const dump = process.argv.includes('--dump')

// 实测快照：gdstudio 搜「晴天 周杰伦」的前 20 条（2026-11-15）。
// 关键事实是**没有一条是周杰伦原唱**，而器乐/伴奏版的时长与原曲几乎一致，
// 字节数体检（isPreviewSize）对它完全无效——这正是「只有伴奏没人声」的来源。
const GDSTUDIO_SNAPSHOT = [
  ['晴天 (原唱 周杰伦)', 'RyaVocal'],
  ['晴天 (女声版))', 'GYBeat'],
  ['晴天', '梦里啥都有'],
  ['晴天 (弦乐版)', '球球忘不掉'],
  ['晴天', '舟子'],
  ['晴天(DJ版)', 'DJ阿罗'],
  ['晴天（史詩版）', 'EPX Music 4 Life'],
  ['江南', '林俊杰'],
  ['晴天 (钢琴版) [原唱: 周杰伦]', '纪钧瀚 (Bryan Chi)'],
  ['晴天', 'JustForFun'],
  ['可惜不是你', '梁静茹'],
  ['絶対晴天！！', 'P丸様。'],
  ['晴天 (钢琴版)', 'CIP Music'],
  ['晴天', '空匪'],
  ['温柔', '五月天'],
  ['遇见', '孙燕姿'],
  ['晴天娃娃', '吴青峰'],
  ['十年', '陈奕迅'],
  ['晴天 (女生版)', '余不不'],
  ['Like Sunday, Like Rain', 'Ed Harcourt'],
]

/** 把 (标题, 歌手) 快照转成上游响应形状 */
function asUpstream(rows, startId = 9000) {
  return rows.map(([name, artist], i) => ({
    id: String(startId + i),
    url_id: String(startId + i),
    name,
    artist: [artist],
    duration: 0, // gdstudio 侧不带时长，这一段就是要验证「没有时长也必须挡住」
  }))
}

// 期望通过（真实存在的同曲演唱版）
const SHOULD_PASS = [
  // 同歌手、同名，无版本标记 → 应通过
  [{ name: '晴天', artist: ['周杰伦'], duration: 269 }, true, '同歌手同名'],
  // 同歌手的现场版：允许（是同一首歌的另一种录音，仍有人声）
  [{ name: '晴天 (Live)', artist: ['周杰伦'], duration: 269 }, true, '同歌手现场版'],
  // 歌手串里含 feat / 合作者：交集成立即通过
  [{ name: '晴天', artist: ['周杰伦', '五月天'], duration: 270 }, true, '合唱版本'],
]

// 期望被弃用（本次修复的核心）
const SHOULD_REJECT = [
  [{ name: '晴天 (伴奏)', artist: ['周杰伦'], duration: 269 }, '纯伴奏'],
  [{ name: '晴天 (KTV版伴奏)', artist: ['周杰伦'], duration: 269 }, 'KTV 伴奏'],
  [{ name: '晴天 (钢琴版)', artist: ['周杰伦'], duration: 269 }, '纯钢琴（括号内器乐标记）'],
  [{ name: '晴天 (弦乐版) [原唱: 周杰伦]', artist: ['周杰伦'], duration: 269 }, '弦乐版'],
  [{ name: '晴天 (Instrumental)', artist: ['周杰伦'], duration: 269 }, '英文伴奏标记'],
  [{ name: '晴天', artist: ['梦里啥都有'], duration: 269 }, '翻唱（歌手不匹配）'],
  [{ name: '晴天 (原唱 周杰伦)', artist: ['RyaVocal'], duration: 269 }, '挂原唱名号的翻唱'],
  [{ name: '江南', artist: ['周杰伦'], duration: 269 }, '同名不同曲'],
  [{ name: '晴天', artist: ['周杰伦'], duration: 40 }, '片段（时长不符）'],
]

// 产物放在 node_modules 下的临时目录：系统 temp 在受限环境里不可写（实测 Access denied），
// 而 node_modules 一定在、也不会进版本库。
const tmp = join(root, 'node_modules', '.cache', 'alt-pick-smoke')
let failed = 0
try {
  mkdirSync(tmp, { recursive: true })
  const outfile = join(tmp, 'music.mjs')
  const entry = join(tmp, 'entry.ts')
  const entryTypes = join(tmp, 'entry-types.ts')
  writeFileSync(
    entry,
    `export { pickAltCandidates } from '${root.replace(/\\/g, '/')}/server/music.ts'`,
  )
  writeFileSync(
    entryTypes,
    `export { isNonVocalTitle } from '${root.replace(/\\/g, '/')}/src/hooks/player/types.ts'`,
  )
  await build({
    entryPoints: [join(tmp, 'entry.ts')],
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    packages: 'external',
    logLevel: 'silent',
  })
  const { pickAltCandidates } = await import(pathToFileURL(outfile).href)

  const pick = (list, name, artist, dur, exclude = 'none') =>
    pickAltCandidates(list, name, artist, dur, exclude)

  // ① 真实快照：一个都不该通过（列表里没有周杰伦原唱）
  const real = pick(asUpstream(GDSTUDIO_SNAPSHOT), '晴天', '周杰伦', 269)
  if (real.length !== 0) {
    failed += 1
    console.log(`✗ 真实快照仍有 ${real.length} 条通过：${JSON.stringify(real)}`)
  } else {
    console.log(`✓ 真实快照（20 条翻唱/器乐版）全部弃用`)
  }
  if (dump) {
    for (const [name, artist] of GDSTUDIO_SNAPSHOT) {
      const one = pick(asUpstream([[name, artist]]), '晴天', '周杰伦', 269)
      console.log(`  ${one.length ? '通过' : '弃用'}  ${name} — ${artist}`)
    }
  }

  // ② 应通过
  for (const [item, _expect, label] of SHOULD_PASS) {
    const got = pick([{ id: '1', url_id: '1', ...item }], '晴天', '周杰伦', 269)
    if (got.length !== 1) {
      failed += 1
      console.log(`✗ 应通过但被弃用：${label}（${JSON.stringify(item)}）`)
    } else {
      console.log(`✓ 通过：${label}`)
    }
  }

  // ③ 应弃用
  for (const [item, label] of SHOULD_REJECT) {
    const got = pick([{ id: '2', url_id: '2', ...item }], '晴天', '周杰伦', 269)
    if (got.length !== 0) {
      failed += 1
      console.log(`✗ 应弃用却通过：${label}（${JSON.stringify(item)}）`)
    } else {
      console.log(`✓ 弃用：${label}`)
    }
  }

  // ④ 排除当前曲目：即使它通过全部甄别也不该再被取一次
  const self = pick(
    [{ id: '42', url_id: '42', name: '晴天', artist: ['周杰伦'], duration: 269 }],
    '晴天',
    '周杰伦',
    269,
    '42',
  )
  if (self.length !== 0) {
    failed += 1
    console.log('✗ 当前曲目未被排除')
  } else {
    console.log('✓ 当前曲目已排除')
  }

  // ⑤ 双失守（无歌手信息且无时长）→ 整条 lane 放弃
  const blind = pick(
    [{ id: '7', url_id: '7', name: '晴天', artist: [], duration: 0 }],
    '晴天',
    '',
    0,
  )
  if (blind.length !== 0) {
    failed += 1
    console.log('✗ 双失守状态下仍放行了候选')
  } else {
    console.log('✓ 双失守状态整条 lane 放弃')
  }

  // ⑥ 渲染层那份同源判定（搜索结果去重用的 isNonVocalTitle）必须与服务端口径一致。
  // 两处代码跨进程无法共享，各自实现，所以用同一组样例把它们钉在一起防漂移。
  const typesOut = join(tmp, 'types.mjs')
  await build({
    entryPoints: [join(tmp, 'entry-types.ts')],
    outfile: typesOut,
    bundle: true,
    format: 'esm',
    platform: 'node',
    logLevel: 'silent',
  })
  const { isNonVocalTitle } = await import(pathToFileURL(typesOut).href)
  const TITLE_CASES = [
    ['晴天', false],
    ['晴天 (Live)', false],
    ['吉他手', false], // 真实曲名含「吉他」，不能被当成器乐版
    ['晴天 (伴奏)', true],
    ['晴天 (钢琴版)', true],
    ['晴天（弦乐版）', true],
    ['晴天 - Instrumental', true],
  ]
  for (const [title, expect] of TITLE_CASES) {
    const got = isNonVocalTitle(title)
    if (got !== expect) {
      failed += 1
      console.log(`✗ isNonVocalTitle("${title}") = ${got}，应为 ${expect}`)
    }
  }
  console.log(`✓ 渲染层 isNonVocalTitle 与服务端口径一致（${TITLE_CASES.length} 例）`)
} finally {
  rmSync(tmp, { recursive: true, force: true })
}

console.log(failed ? `\n${failed} 项未通过` : '\n全部通过')
process.exit(failed ? 1 : 0)
