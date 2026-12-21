// 搜索页去重 / 结果行清洗回归（离线、零网络）。
//
//   node scripts/search-dedupe-verify.mjs     或    npm run search:dedupe
//
// 覆盖已确认口径：
//   · 去重按「同版本曲名 + 歌手集合」合并：括号里的版本副标题（依然依然 / DJ版 / Live / 伴奏）是
//     版本身份的一部分，不许抹掉——原版与 DJ 单曲版必须各自成行（2026-12-20「小熊 金志文」点开
//     听到 DJ 重编版的回归：旧键把原版并进《小熊（依然依然）》这一行后整个消失）；
//   · 同一版本的跨平台条目仍合并为一行（全角/半角括号、空白、大小写、方头括号差异都能对上），
//     sources 每平台只记一条；
//   · 多歌手集合忽略顺序 / 分隔符，同名不同歌手不成同键；
//   · 非演唱版（伴奏 / 纯器乐 / 钢琴版）结果行默认隐藏，搜索词本身在找这类版本时放行；
//   · SearchPage 接线：merged 先 dedupeSongs 再 filterSearchRows，依赖 rawResults + submittedKeyword。
import { build } from 'esbuild'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const root = process.cwd()
let pass = 0
const failures = []

function check(name, fn) {
  try {
    fn()
    pass++
  } catch (e) {
    failures.push(`${name}: ${e.message}`)
  }
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg || '断言失败')
}
function eq(actual, expected, msg) {
  if (actual !== expected) {
    throw new Error(
      `${msg ?? '值不相等'}：实际 ${JSON.stringify(actual)}，期望 ${JSON.stringify(expected)}`,
    )
  }
}
function deepEq(actual, expected, msg) {
  const a = JSON.stringify(actual)
  const b = JSON.stringify(expected)
  if (a !== b) throw new Error(`${msg ?? '结构不相等'}：实际 ${a}，期望 ${b}`)
}

const row = (id, name, artists, source = 'netease') => ({ id, name, artists, source })
const names = (list) => list.map((s) => `${s.name}|${s.artists}`)
const srcs = (s) => (s.sources ?? []).map((x) => `${x.source}:${x.id}`)

// 产物放项目内的 logs/：部分受限环境禁止写系统临时目录（与 search-filter-verify 同口径）
const dir = join(root, 'logs', '.search-dedupe-verify')
mkdirSync(dir, { recursive: true })
try {
  const outfile = join(dir, 'searchDedupe.mjs')
  await build({
    entryPoints: [join(root, 'src/lib/searchDedupe.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node20',
    outfile,
    logLevel: 'silent',
  })
  const { versionTitleKey, dedupeSongs, filterSearchRows, rankSearchRows } = await import(
    pathToFileURL(outfile).href
  )

  // ── versionTitleKey ──
  check('versionTitleKey：只统一全半角 / 括号样式 / 空白 / 大小写，保留括号里的版本名', () => {
    eq(versionTitleKey('小熊（依然依然）'), '小熊(依然依然)')
    eq(versionTitleKey('小熊 (依然依然)'), '小熊(依然依然)')
    eq(versionTitleKey('Shape 【Of】 You'), 'shape[of]you')
    eq(versionTitleKey('晴天'), '晴天')
  })
  check('versionTitleKey：原版与带括号副标题的版本键不相等', () => {
    assert(versionTitleKey('小熊（依然依然）') !== versionTitleKey('小熊'))
  })

  // ── dedupeSongs ──
  check('回归：原版与 DJ 单曲版各自成行，原版不被吞掉（小熊 金志文）', () => {
    const merged = dedupeSongs([
      row('3469249965', '小熊（依然依然）', '金志文'),
      row('3459498739', '小熊', '金志文'),
      row('3459498747', '小熊 (伴奏)', '金志文'),
    ])
    deepEq(names(merged), ['小熊（依然依然）|金志文', '小熊|金志文', '小熊 (伴奏)|金志文'])
    eq(merged[0].id, '3469249965')
    eq(merged[1].id, '3459498739')
  })

  check('同版本的跨平台条目仍合并为一行，sources 收齐三平台', () => {
    const merged = dedupeSongs([
      row('3469249965', '小熊（依然依然）', '金志文', 'netease'),
      row('004IiAmv0HMz5G', '小熊 (依然依然)', '金志文', 'tencent'),
      row('1f534aa9c430706e9a7d252fe4ce11d9', '小熊(依然依然)', '金志文', 'kugou'),
    ])
    eq(merged.length, 1)
    deepEq(srcs(merged[0]), [
      'netease:3469249965',
      'tencent:004IiAmv0HMz5G',
      'kugou:1f534aa9c430706e9a7d252fe4ce11d9',
    ])
  })

  check('同平台重复只记一条 source，且保留首条为主条目', () => {
    const merged = dedupeSongs([
      row('3459498739', '小熊', '金志文', 'netease'),
      row('3459498740', '小熊 ', '金志文', 'netease'),
      row('002x8gmn18F4b1', '小熊', '金志文', 'tencent'),
    ])
    eq(merged.length, 1)
    eq(merged[0].id, '3459498739')
    deepEq(srcs(merged[0]), ['netease:3459498739', 'tencent:002x8gmn18F4b1'])
  })

  check('多歌手集合忽略顺序 / 分隔符；同名不同歌手不成同键', () => {
    const duo = dedupeSongs([
      row('1', '合唱歌', '王靖雯, 鹿晓希LUCY', 'netease'),
      row('2', '合唱歌', '鹿晓希LUCY/王靖雯', 'kugou'),
      row('3', '小熊', '金志文', 'netease'),
      row('4', '小熊', '烟嗓哥', 'netease'),
    ])
    deepEq(names(duo), ['合唱歌|王靖雯, 鹿晓希LUCY', '小熊|金志文', '小熊|烟嗓哥'])
    deepEq(srcs(duo[0]), ['netease:1', 'kugou:2'])
  })

  // ── filterSearchRows ──
  check('非演唱版（伴奏 / 钢琴版）结果行默认隐藏', () => {
    const merged = dedupeSongs([
      row('3469249965', '小熊（依然依然）', '金志文'),
      row('3459498739', '小熊', '金志文'),
      row('3459498747', '小熊 (伴奏)', '金志文'),
      row('1945894789', '晴天 (钢琴版) [原唱: 周杰伦]', '纪钧瀚 (Bryan Chi)'),
    ])
    deepEq(names(filterSearchRows(merged, '小熊 金志文')), [
      '小熊（依然依然）|金志文',
      '小熊|金志文',
    ])
    deepEq(names(filterSearchRows(merged, '晴天 钢琴版')), names(merged))
    deepEq(names(filterSearchRows(merged, '晴天 伴奏')), names(merged))
  })

  // ── rankSearchRows ──
  check('rankSearchRows：「周杰伦 晴天」真实列表里原唱（QQ/酷狗）置顶，翻唱/Beat 让位', () => {
    const list = [
      row('2668397359', '晴天 (原唱 周杰伦)', 'RyaVocal'),
      row('3405047412', '周杰伦“晴天”PopxTrap Beat', 'NYONTHEBEAT'),
      row('2731597267', '周杰伦-晴天 (DJ苏天伦版)', '苏天伦'),
      row('2064191772', '晴天周杰伦(从前从前有个人爱你很久)', '沈幼楚'),
      row('0039MnYb0qxYhV', '晴天', '周杰伦', 'tencent'),
      row('001naPHz2ER9qv', '晴天', '林俊杰, 周杰伦', 'tencent'),
      row('eb2cd30dd7258994f008e6dbdce79024', '晴天 (Live)', '周杰伦', 'kugou'),
    ]
    const ranked = rankSearchRows(list, '周杰伦 晴天')
    deepEq(names(ranked), [
      '晴天|周杰伦',
      '晴天|林俊杰, 周杰伦',
      '晴天 (Live)|周杰伦',
      '晴天 (原唱 周杰伦)|RyaVocal',
      '周杰伦“晴天”PopxTrap Beat|NYONTHEBEAT',
      '周杰伦-晴天 (DJ苏天伦版)|苏天伦',
      '晴天周杰伦(从前从前有个人爱你很久)|沈幼楚',
    ])
    eq(ranked[0].id, '0039MnYb0qxYhV', '原唱《晴天》应排第一行')
  })

  check('rankSearchRows：「林宥嘉 说谎」真实列表里原唱置顶，15 条 cover 不再压在上面', () => {
    const list = [
      row('493452307', '郑子威- 说谎 粤语版（Cover 林宥嘉）', '郑子威'),
      row('1960446873', '说谎（cover：林宥嘉）', '风雨不惧1'),
      row('1444249680', '林宥嘉-说谎 钢琴版（杨骏 remix）', '杨骏'),
      row('000W95Fk3lAVxV', '说谎', '林宥嘉', 'tencent'),
      row('000ThWhL0Oc4fT', '说谎(dj 韩旭)', '林宥嘉', 'tencent'),
      row('0e3f967fa86219e3f862ceef1c051fd3', '说谎 (Live)', '林宥嘉', 'kugou'),
      row('dd4297caa112ca97c3796fef5d3b2d94', '说谎 (DJ版)', '林宥嘉, DJ', 'kugou'),
    ]
    const ranked = rankSearchRows(list, '林宥嘉 说谎')
    eq(ranked[0].id, '000W95Fk3lAVxV', '原唱《说谎》应排第一行')
    // 命中组内部保持原相对顺序（稳定分区）；未命中的翻唱保持原顺序排在后面
    deepEq(names(ranked), [
      '说谎|林宥嘉',
      '说谎(dj 韩旭)|林宥嘉',
      '说谎 (Live)|林宥嘉',
      '说谎 (DJ版)|林宥嘉, DJ',
      '郑子威- 说谎 粤语版（Cover 林宥嘉）|郑子威',
      '说谎（cover：林宥嘉）|风雨不惧1',
      '林宥嘉-说谎 钢琴版（杨骏 remix）|杨骏',
    ])
  })

  check('rankSearchRows：高仿艺人名（「周杰伦.」「HF薛之谦」）不置顶——完全相等而非包含', () => {
    const list = [
      row('a', '稻香(治愈版)', '周杰伦., 街道办GDC/欧阳耀莹.'),
      row('b', '演员', 'HF薛之谦'),
      row('c', '稻香', '周杰伦', 'tencent'),
    ]
    deepEq(names(rankSearchRows(list, '周杰伦 稻香')), [
      '稻香|周杰伦',
      '稻香(治愈版)|周杰伦., 街道办GDC/欧阳耀莹.',
      '演员|HF薛之谦',
    ])
    deepEq(names(rankSearchRows(list, '薛之谦 演员')), names(list), '无歌手完全命中时应原样返回')
  })

  check('rankSearchRows：单 token 查询不重排；无命中原样返回（同一引用）', () => {
    const list = [row('1', '晴天 (原唱 周杰伦)', 'RyaVocal'), row('2', '晴天', '周杰伦', 'tencent')]
    eq(rankSearchRows(list, '晴天'), list, '单 token 应原样返回')
    eq(rankSearchRows(list, '林俊杰 江南'), list, '无歌手命中应原样返回')
  })

  check('rankSearchRows：带空格的英文艺名按相邻 token 拼接命中（Ed Sheeran）', () => {
    const list = [
      row('1', 'Shape of You (Cover)', 'Cover Guy'),
      row('2', 'Shape of You', 'Ed Sheeran', 'tencent'),
    ]
    deepEq(names(rankSearchRows(list, 'Ed Sheeran Shape of You')), [
      'Shape of You|Ed Sheeran',
      'Shape of You (Cover)|Cover Guy',
    ])
  })

  check(
    '端到端：真实三平台「小熊 金志文」原始行 → 原版《小熊》与《小熊（依然依然）》并列可选',
    () => {
      const raw = [
        row('3469249965', '小熊（依然依然）', '金志文', 'netease'),
        row('3459498739', '小熊', '金志文', 'netease'),
        row('3459498747', '小熊 (伴奏)', '金志文', 'netease'),
        row('3469767620', '金志文的小熊有一把子力气', '知艺', 'netease'),
        row('002U9M4v227uML', '小熊 (请你抱着我抱着我)', '金志文', 'tencent'),
        row('004IiAmv0HMz5G', '小熊 (依然依然)', '金志文', 'tencent'),
        row('002ccmwm4dsaLi', '小熊 (请你抱着我抱着我)', '金志文', 'tencent'),
        row('002x8gmn18F4b1', '小熊', '金志文', 'tencent'),
        row('1f534aa9c430706e9a7d252fe4ce11d9', '小熊', '金志文', 'kugou'),
        row('c59c6f32d6e82e8ca357404c01069a54', '小熊', '金志文', 'kugou'),
        row(
          'ef5b260a95afee848f2ce9cbb969533f',
          '金志文《小熊 (请你抱着我抱着我)(DJ阿悦版)》',
          '宝藏歌单挖掘姬',
          'kugou',
        ),
        row('0487b07d21062d8e5ae6f6435fcef5eb', '小熊 (20秒天冷冷混音版片段)', '金志文', 'kugou'),
      ]
      const shown = filterSearchRows(dedupeSongs(raw), '小熊 金志文')
      deepEq(names(shown), [
        '小熊（依然依然）|金志文',
        '小熊|金志文',
        '金志文的小熊有一把子力气|知艺',
        '小熊 (请你抱着我抱着我)|金志文',
        '金志文《小熊 (请你抱着我抱着我)(DJ阿悦版)》|宝藏歌单挖掘姬',
        '小熊 (20秒天冷冷混音版片段)|金志文',
      ])
      eq(shown[0].id, '3469249965', '首行仍是官方 DJ 单曲版')
      deepEq(srcs(shown[0]), ['netease:3469249965', 'tencent:004IiAmv0HMz5G'])
      eq(shown[1].id, '3459498739', '原版《小熊》（男人局）必须保留在列表里')
      deepEq(srcs(shown[1]), [
        'netease:3459498739',
        'tencent:002x8gmn18F4b1',
        'kugou:1f534aa9c430706e9a7d252fe4ce11d9',
      ])
    },
  )

  check('端到端：小熊 金志文 排序后金志文本人的各行在不相关上传者之前，原版行仍排第 2', () => {
    const list = [
      '小熊（依然依然）',
      '小熊',
      '小熊 (请你抱着我抱着我)',
      '小熊 (20秒天冷冷混音版片段)',
    ].map((n, i) => row(`j${i}`, n, '金志文', 'netease'))
    list.push(
      row('z1', '金志文的小熊有一把子力气', '知艺', 'netease'),
      row('z2', '金志文《小熊 (请你抱着我抱着我)(DJ阿悦版)》', '宝藏歌单挖掘姬', 'kugou'),
    )
    deepEq(names(rankSearchRows(list, '小熊 金志文')), [
      '小熊（依然依然）|金志文',
      '小熊|金志文',
      '小熊 (请你抱着我抱着我)|金志文',
      '小熊 (20秒天冷冷混音版片段)|金志文',
      '金志文的小熊有一把子力气|知艺',
      '金志文《小熊 (请你抱着我抱着我)(DJ阿悦版)》|宝藏歌单挖掘姬',
    ])
  })

  // ── 组件接线核对 ──
  const src = readFileSync(join(root, 'src/components/SearchPage.tsx'), 'utf8')
  check(
    'SearchPage：merged 先 dedupeSongs 再 filterSearchRows，依赖 rawResults + submittedKeyword',
    () => {
      assert(
        /useMemo\(\s*\(\)\s*=>\s*filterSearchRows\(dedupeSongs\(rawResults\),\s*submittedKeyword\),\s*\[rawResults,\s*submittedKeyword\],?\s*\)/.test(
          src,
        ),
        'merged 应为 useMemo(() => filterSearchRows(dedupeSongs(rawResults), submittedKeyword), [rawResults, submittedKeyword])',
      )
    },
  )
  check('SearchPage：使用 searchDedupe 的同一份实现，不再自带第二份 dedupeSongs', () => {
    assert(src.includes("from '../lib/searchDedupe'"), 'SearchPage 应 import ../lib/searchDedupe')
    assert(!/function\s+dedupeSongs/.test(src), 'SearchPage 不应再本地定义 dedupeSongs')
  })
  check('SearchPage：展示列表取 rankSearchRows(matched, submittedKeyword) 的结果', () => {
    assert(
      /useMemo\(\s*\(\)\s*=>\s*rankSearchRows\(matched,\s*submittedKeyword\),\s*\[matched,\s*submittedKeyword\],?\s*\)/.test(
        src,
      ),
      'ranked 应为 useMemo(() => rankSearchRows(matched, submittedKeyword), [matched, submittedKeyword])',
    )
    assert(
      /if\s*\(filter\s*===\s*'all'\)\s*return\s+ranked/.test(src),
      'results 在 filter=all 时应返回 ranked',
    )
    assert(
      !/if\s*\(filter\s*===\s*'all'\)\s*return\s+matched/.test(src),
      'results 不应再直接返回未排序的 matched',
    )
  })

  if (failures.length) {
    console.error(`✗ 搜索去重自检失败 ${failures.length} 项：`)
    for (const f of failures) console.error('  - ' + f)
    process.exitCode = 1
  } else {
    console.log(`✓ 搜索去重自检通过（${pass} 项）`)
  }
} catch (err) {
  console.error('✗ 搜索去重自检异常：', err)
  process.exitCode = 1
}
