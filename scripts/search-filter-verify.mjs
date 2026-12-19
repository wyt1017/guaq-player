// 搜索相关性过滤自检（离线、零网络）。
//
//   node scripts/search-filter-verify.mjs     或    npm run search:filter
//   （与 search-relevance-verify.mjs 的 npm run search:verify 区分开，避免 package.json 重复键）
//
// 覆盖已确认口径：
//   · 关键词按空白拆 token，忽略大小写与首尾空格；
//   · 所有 token 都必须在「标题 + 歌手名」组合中命中；
//   · 过滤基准是已提交的搜索词（组件接线静态核对：不随输入框实时变化重滤旧结果）；
//   · 无匹配返回空结果（由 SearchPage 的空态提示承接）。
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

// 产物放项目内的 logs/：部分受限环境禁止写系统临时目录（与 search-relevance-verify 同口径）
const dir = join(root, 'logs', '.search-filter-verify')
mkdirSync(dir, { recursive: true })
try {
  const outfile = join(dir, 'searchFilter.mjs')
  await build({
    entryPoints: [join(root, 'src/lib/searchFilter.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node20',
    outfile,
    logLevel: 'silent',
  })
  const { keywordTokens, filterSongsByKeyword } = await import(pathToFileURL(outfile).href)

  const songs = [
    { id: 1, name: '晴天', artists: '周杰伦' },
    { id: 2, name: '七里香', artists: '周杰伦' },
    { id: 3, name: '十年', artists: '陈奕迅' },
    { id: 4, name: 'Shape of You', artists: 'Ed Sheeran' },
  ]
  const ids = (list) => list.map((s) => s.id)

  check('关键词按空白拆 token，忽略大小写与首尾空格', () => {
    deepEq(keywordTokens('  周杰伦   晴天  '), ['周杰伦', '晴天'])
    deepEq(keywordTokens('Shape   OF you'), ['shape', 'of', 'you'])
    deepEq(keywordTokens('   '), [])
  })

  check('多词查询：所有 token 都在「标题 + 歌手名」组合中命中（顺序无关）', () => {
    deepEq(ids(filterSongsByKeyword(songs, '周杰伦 晴天')), [1])
    deepEq(ids(filterSongsByKeyword(songs, '晴天 周杰伦')), [1])
    deepEq(ids(filterSongsByKeyword(songs, '  周杰伦   晴天  ')), [1])
  })

  check('大小写与跨字段（标题 + 歌手）匹配', () => {
    deepEq(ids(filterSongsByKeyword(songs, 'sheeran shape')), [4])
    deepEq(ids(filterSongsByKeyword(songs, 'SHAPE OF YOU')), [4])
  })

  check('单词命中标题或歌手名', () => {
    deepEq(ids(filterSongsByKeyword(songs, '周杰伦')), [1, 2])
    deepEq(ids(filterSongsByKeyword(songs, '十年')), [3])
  })

  check('无匹配返回空结果（不再保留全部结果）', () => {
    deepEq(ids(filterSongsByKeyword(songs, '周杰伦 十年')), [])
    deepEq(ids(filterSongsByKeyword(songs, '不存在的歌名 xyz')), [])
  })

  check('空关键词/纯空白不过滤', () => {
    deepEq(ids(filterSongsByKeyword(songs, '')), [1, 2, 3, 4])
    deepEq(ids(filterSongsByKeyword(songs, '   ')), [1, 2, 3, 4])
  })

  // 组件接线核对：过滤必须基于已提交搜索词，而不是输入框实时 keyword
  const src = readFileSync(join(root, 'src/components/SearchPage.tsx'), 'utf8')
  check('SearchPage：matched 基于 submittedKeyword 过滤，且依赖项不含实时 keyword', () => {
    assert(
      /useMemo\(\s*\(\)\s*=>\s*filterSongsByKeyword\(merged,\s*submittedKeyword\),\s*\[merged,\s*submittedKeyword\],?\s*\)/.test(
        src,
      ),
      'matched 应为 useMemo(() => filterSongsByKeyword(merged, submittedKeyword), [merged, submittedKeyword])',
    )
  })
  check('SearchPage：runSearch 提交搜索时保存 submittedKeyword', () => {
    assert(/const kw = raw\.trim\(\)/.test(src), 'runSearch 应保留 trim 逻辑')
    assert(
      /setKeyword\(kw\)[\s\S]{0,240}setSubmittedKeyword\(kw\)/.test(src),
      'runSearch 应同时 setSubmittedKeyword(kw)',
    )
  })
  check('SearchPage：输入框实时变化只改 keyword（清空时才重置已提交词）', () => {
    assert(
      /if \(!v\.trim\(\)\) \{[\s\S]{0,200}setSubmittedKeyword\(''\)/.test(src),
      '清空输入时应重置 submittedKeyword',
    )
    // onChange 主体中不应出现 setSubmittedKeyword(kw) 之类的实时提交
    // （v1.14.0 起输入框收敛为 SearchBox 基础件，回调参数为值 v 而非事件 e）
    const onChangeBlock = /onChange=\{\((?:e|v)\) => \{([\s\S]*?)\n\s*\}\}/.exec(src)?.[1] ?? ''
    assert(onChangeBlock.includes('setKeyword(v)'), '输入框 onChange 应更新 keyword')
    assert(
      !/setSubmittedKeyword\((?!'')/.test(onChangeBlock),
      'onChange 不应提交新的 submittedKeyword',
    )
  })
  check('SearchPage：无匹配空结果提示使用已提交搜索词', () => {
    assert(
      src.includes('`没找到「${submittedKeyword.trim() || keyword.trim()}」相关的歌曲`'),
      '空结果标题应展示已提交搜索词',
    )
  })

  if (failures.length) {
    console.error(`✗ 搜索过滤自检失败 ${failures.length} 项：`)
    for (const f of failures) console.error('  - ' + f)
    process.exitCode = 1
  } else {
    console.log(`✓ 搜索过滤自检通过（${pass} 项）`)
  }
} catch (err) {
  console.error('✗ 搜索过滤自检异常：', err)
  process.exitCode = 1
}
