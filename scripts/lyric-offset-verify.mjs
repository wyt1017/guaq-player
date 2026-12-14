// 按歌曲歌词校准验证：把 src/hooks/useLyricPrefs.ts 搬进 Node，断言
// 「本曲优先 / 未校准回退全局 / 互不污染 / 持久化 / 脏数据过滤 / 账号作用域」。
//
// 为什么需要它：这次改动的核心是「校准一首不能带偏其他歌」——而这条一旦写错
// （比如回退条件反了、key 拼错），表现是**所有歌一起偏**，用户会直接认为校准功能
// 是坏的，且只有真实播放多首歌才看得出来。
//
// 用法：node scripts/lyric-offset-verify.mjs      （或 npm run lyric:verify）
import { build } from 'esbuild'
import { mkdirSync } from 'node:fs'
import { join, resolve as resolvePath } from 'node:path'
import { pathToFileURL } from 'node:url'

const MOCKS = {
  // React 的 useSyncExternalStore 在组件外不可调用（会读 null dispatcher）。
  // 这里替成「直接取快照」——本脚本只验数据层语义，不验渲染。
  'mock:react': `
    export function useSyncExternalStore(subscribe, getSnapshot) { return getSnapshot() }
  `,
  // 账号作用域：默认不加后缀（未登录），测试里可切到某个 uid
  'mock:scope': `
    export const LOCAL_SCOPE = 'local'
    export function currentScope() { return globalThis.__scope ?? LOCAL_SCOPE }
    export function hasAccountScope() { return !!globalThis.__scope }
    export function scopedKey(k) {
      const s = globalThis.__scope
      return s && s !== LOCAL_SCOPE ? k + '@' + s : k
    }
  `,
}

const ROUTES = {
  'src/lib/accountScope': 'mock:scope',
}

const stubPlugin = {
  name: 'stub',
  setup(b) {
    b.onResolve({ filter: /.*/ }, (args) => {
      const p = args.path.replace(/\\/g, '/')
      if (p.startsWith('mock:')) return { path: p, namespace: 'mock' }
      // react 走 node_modules 解析，路径比对命中不了，单独拦
      if (p === 'react') return { path: 'mock:react', namespace: 'mock' }
      if (args.namespace !== 'file' && args.namespace !== '') return null
      const abs = resolvePath(args.resolveDir || process.cwd(), p).replace(/\\/g, '/')
      for (const [frag, ns] of Object.entries(ROUTES)) {
        if (abs.endsWith('/' + frag)) return { path: ns, namespace: 'mock' }
      }
      return null
    })
    b.onLoad({ filter: /.*/, namespace: 'mock' }, (args) => {
      const contents = MOCKS[args.path]
      if (!contents) return { errors: [{ text: `missing mock: ${args.path}` }] }
      return { contents, loader: 'js' }
    })
  },
}

const dir = join(process.cwd(), 'logs')
mkdirSync(dir, { recursive: true })
const outfile = join(dir, 'lyric-offset.mjs')
await build({
  entryPoints: ['src/hooks/useLyricPrefs.ts'],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node18',
  plugins: [stubPlugin],
  logLevel: 'silent',
  outfile,
})

// ── localStorage 桩 ──
const store = new Map()
const ls = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
  clear: () => store.clear(),
}
globalThis.localStorage = ls
globalThis.window = { localStorage: ls }
globalThis.__scope = undefined

let passed = 0
let failed = 0
function check(label, cond, extra = '') {
  if (cond) {
    passed++
    console.log(`  ✓ ${label}`)
  } else {
    failed++
    console.log(`  ✗ ${label}${extra ? ` —— ${extra}` : ''}`)
  }
}

/** 每次 import 用不同 query 拿到全新模块实例（模拟重启应用） */
let importSeq = 0
const fresh = () => import(pathToFileURL(outfile).href + `?n=${++importSeq}`)

console.log('按歌曲歌词校准')

// 1) 默认态
{
  store.clear()
  const m = await fresh()
  check('默认全局 offset 为 0', m.getLyricOffset('') === 0)
  check('未校准的歌回退全局 0', m.getLyricOffset('netease:1') === 0)
  check('未校准时 hasLyricOffset 为 false', m.hasLyricOffset('netease:1') === false)
}

// 2) 本曲校准不影响其他歌
{
  store.clear()
  const m = await fresh()
  m.setLyricOffset('netease:1', 2)
  check('本曲偏移生效', m.getLyricOffset('netease:1') === 2)
  check(
    '另一首歌不受影响（核心断言）',
    m.getLyricOffset('netease:2') === 0,
    `实际 ${m.getLyricOffset('netease:2')}`,
  )
  check('另一平台同 id 也不受影响', m.getLyricOffset('tencent:1') === 0)
  check('hasLyricOffset 只认本曲', m.hasLyricOffset('netease:1') && !m.hasLyricOffset('netease:2'))
}

// 3) 负偏移
{
  store.clear()
  const m = await fresh()
  m.setLyricOffset('netease:1', -1.5)
  check('负偏移（延后）生效', m.getLyricOffset('netease:1') === -1.5)
}

// 4) 清除本曲校准后回退全局
{
  store.clear()
  const m = await fresh()
  m.setLyricOffset('netease:1', 3)
  m.clearLyricOffset('netease:1')
  check('清除后回退全局', m.getLyricOffset('netease:1') === 0)
  check('清除后 hasLyricOffset 为 false', m.hasLyricOffset('netease:1') === false)
  check(
    '清除不存在的 key 不报错',
    (() => {
      m.clearLyricOffset('nope')
      return true
    })(),
  )
}

// 5) 已校准的歌不跟随全局改动（否则「校准一首带偏全部」会借全局值回来）
{
  store.clear()
  const m = await fresh()
  m.setLyricOffset('netease:1', 2)
  const hook = m.useLyricPrefs()
  hook.applyLyricPrefs({ offset: 5 })
  check(
    '全局改为 5 后，本曲仍是 2',
    m.getLyricOffset('netease:1') === 2,
    `实际 ${m.getLyricOffset('netease:1')}`,
  )
  check(
    '未校准的歌跟随全局 5',
    m.getLyricOffset('netease:2') === 5,
    `实际 ${m.getLyricOffset('netease:2')}`,
  )
}

// 6) 非法输入被忽略
{
  store.clear()
  const m = await fresh()
  m.setLyricOffset('', 2)
  check('空 key 被忽略', m.getLyricOffset('') === 0)
  m.setLyricOffset('netease:1', Number.NaN)
  check('NaN 被忽略', m.getLyricOffset('netease:1') === 0)
  m.setLyricOffset('netease:1', Number.POSITIVE_INFINITY)
  check('Infinity 被忽略', m.getLyricOffset('netease:1') === 0)
}

// 7) 持久化：重启后仍在
{
  store.clear()
  const m1 = await fresh()
  m1.setLyricOffset('netease:1', 2.5)
  m1.setLyricOffset('tencent:9', -1)
  const m2 = await fresh()
  check('重启后本曲偏移仍在', m2.getLyricOffset('netease:1') === 2.5)
  check('重启后另一首也在', m2.getLyricOffset('tencent:9') === -1)
  check('重启后未校准的仍是 0', m2.getLyricOffset('netease:2') === 0)
}

// 8) 脏存档过滤
{
  store.clear()
  store.set(
    'guaq.lyricOffsets',
    JSON.stringify({ 'netease:1': 'abc', 'netease:2': 1.5, 'netease:3': null }),
  )
  const m = await fresh()
  check('字符串值被丢弃', m.getLyricOffset('netease:1') === 0)
  check('合法值保留', m.getLyricOffset('netease:2') === 1.5)
  check('null 被丢弃', m.getLyricOffset('netease:3') === 0)

  store.clear()
  store.set('guaq.lyricOffsets', JSON.stringify([1, 2, 3]))
  const m2 = await fresh()
  check('数组存档整体拒绝', m2.getLyricOffset('netease:1') === 0)

  store.clear()
  store.set('guaq.lyricOffsets', '{ 不是 JSON')
  const m3 = await fresh()
  check('坏 JSON 不抛错且回退 0', m3.getLyricOffset('netease:1') === 0)
}

// 9) 账号作用域隔离
{
  store.clear()
  globalThis.__scope = undefined
  const m1 = await fresh()
  m1.setLyricOffset('netease:1', 2)
  globalThis.__scope = '123'
  const m2 = await fresh()
  check(
    '切账号后读不到上个账号的校准',
    m2.getLyricOffset('netease:1') === 0,
    `实际 ${m2.getLyricOffset('netease:1')}`,
  )
  m2.setLyricOffset('netease:1', -3)
  globalThis.__scope = undefined
  const m3 = await fresh()
  check(
    '切回后各自的值互不覆盖',
    m3.getLyricOffset('netease:1') === 2,
    `实际 ${m3.getLyricOffset('netease:1')}`,
  )
  globalThis.__scope = undefined
}

// 10) 旧存档兼容：全局 offset 仍被读取，不迁移不丢数据
{
  store.clear()
  store.set('guaq.lyricPrefs', JSON.stringify({ offset: 1.2, fontSize: 22, mode: 'double' }))
  const m = await fresh()
  check(
    '旧全局 offset 仍生效',
    m.getLyricOffset('netease:1') === 1.2,
    `实际 ${m.getLyricOffset('netease:1')}`,
  )
  check('旧存档其他字段未被破坏', m.useLyricPrefs().lyricPrefs.fontSize === 22)
}

// 11) hook 读到的值与数据层一致（三个消费点靠 useLyricOffset 取值）
{
  store.clear()
  const m = await fresh()
  check('useLyricOffset 初始读到 0', m.useLyricOffset('netease:1') === 0)
  m.setLyricOffset('netease:1', 2)
  check('写入后 useLyricOffset 读到新值', m.useLyricOffset('netease:1') === 2)
  check('另一首的 hook 仍读到 0', m.useLyricOffset('netease:2') === 0)
  m.clearLyricOffset('netease:1')
  check('清除后 hook 回到 0', m.useLyricOffset('netease:1') === 0)
  // 旧存档兼容路径下 hook 也要能读到全局值
  store.clear()
  store.set('guaq.lyricPrefs', JSON.stringify({ offset: 1.2 }))
  const m2 = await fresh()
  check(
    'useLyricOffset 能读到旧全局值',
    m2.useLyricOffset('netease:1') === 1.2,
    `实际 ${m2.useLyricOffset('netease:1')}`,
  )
}

console.log(`\n${failed === 0 ? '✓' : '✗'} ${passed} 通过 / ${failed} 失败`)
process.exit(failed === 0 ? 0 : 1)
