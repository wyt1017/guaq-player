// 搜索结果相关性过滤自检（约 1 秒，零网络、零 DOM）。
//
//   node scripts/search-relevance-verify.mjs     或    npm run search:verify
//
// 为什么需要它：三个平台的搜索都是模糊匹配，搜不到时上游照样返回几十上百首无关曲目。
// v1.14.0 的 U1-4 就是「没找到」这个空态永远不出现 —— 搜一个不存在的词，却看到一屏
// 无关的歌和「共 N 首」。过滤规则写松了等于没修，写紧了又会错杀（别名 / 拼音命中），
// 所以把口径钉成断言：既证明「无关的会被滤掉」，也证明「该留的一条不少」。
import { mkdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = process.cwd()
// 产物放项目内的 logs/：部分受限环境禁止写系统临时目录
const dir = path.join(root, 'logs', '.search-verify')
const outfile = path.join(dir, 'searchRelevance.mjs')
await mkdir(dir, { recursive: true })

await build({
  entryPoints: [path.join(root, 'src/lib/searchRelevance.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  outfile,
  logLevel: 'silent',
})

const { normForMatch, keywordTokens, isRelevantSong, filterRelevantSongs } = await import(
  pathToFileURL(outfile).href
)

let failed = 0
const checks = []
function check(label, cond, detail = '') {
  if (cond) {
    checks.push(`✓ ${label}`)
  } else {
    failed += 1
    checks.push(`✗ ${label}${detail ? ` — ${detail}` : ''}`)
  }
}

const song = (name, artists) => ({ name, artists })
const list = [song('晴天', 'A'), song('七里香', 'B'), song('晴天', 'C')]

// ① 搜不到的词：上游返回的无关曲目必须被滤空（「没找到」空态因此才可能出现）
check(
  '无关曲目被滤空',
  filterRelevantSongs([song('晴天', '周杰伦'), song('七里香', '周杰伦')], 'zzzz不存在').length ===
    0,
)

// ② 命中歌名 / 歌手（带版本后缀的歌名也要能命中主名）
check('命中歌名', isRelevantSong(song('晴天 (Live)', '周杰伦'), '晴天'))
check('命中歌手（多歌手分隔）', isRelevantSong(song('七里香', '周杰伦, 温岚'), '周杰伦'))

// ③ 多 token：任一命中即可（刻意宽松，避免错杀）
check('多 token 任一命中即保留', isRelevantSong(song('七里香', '周杰伦'), '晴天 周杰伦'))
check('多 token 全不命中则滤掉', !isRelevantSong(song('七里香', '周杰伦'), '晴天 温岚'))

// ④ 归一化：大小写 / 全角 / 空白 / 标点
check('大小写不敏感', isRelevantSong(song('Jay Chou', 'x'), 'jay'))
check('全角与半角等价', isRelevantSong(song('Ｈello', 'x'), 'hello'))
check('空白与标点被忽略', isRelevantSong(song('刀马旦', '李玟, 周杰伦'), '李玟周杰伦'))

// ⑤ 过滤保持原有顺序（合并顺序与去重语义不归这里管）
const out = filterRelevantSongs(list, '晴天')
check('保持原有顺序', out.length === 2 && out[0] === list[0] && out[1] === list[2])

// ⑥ 空关键词不过滤（调用方本就不该搜空词，这里只是别把列表清空）
check('空关键词不过滤', filterRelevantSongs(list, '   ').length === 3)

// ⑦ 空身份不算相关
check('空歌名 + 空歌手不算相关', !isRelevantSong(song('', ''), '晴天'))

// ⑧ token 归一化
check(
  'token 归一化',
  keywordTokens(' Jay  Chou ').join(',') === 'jay,chou',
  keywordTokens(' Jay  Chou ').join(','),
)
check('归一化会去掉标点', normForMatch('晴天（Live）') === '晴天live', normForMatch('晴天（Live）'))

// ⑨ 接线：纯函数再对，SearchPage 没调用也等于没修 —— 直接断言调用点还在
const pageSrc = await readFile(path.join(root, 'src/components/SearchPage.tsx'), 'utf8')
check(
  'SearchPage 已接入过滤',
  pageSrc.includes('filterRelevantSongs(batches.flat(), kw)'),
  '未找到 setRawResults(filterRelevantSongs(batches.flat(), kw))',
)

console.log(checks.join('\n'))
console.log(failed ? `\n${failed} 项未通过` : `\n全部通过（${checks.length} 项）`)
process.exit(failed ? 1 : 0)
