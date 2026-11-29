// 快捷键自检（零网络、零 DOM、约 1 秒）。
//
// 守四件事：
//   1. 除 Esc 外，每条快捷键至少一个修饰键（「全组合键」是这轮改造的硬要求）；
//   2. 键位不重复，且 matchShortcut 对每条定义都能命中、错修饰键不命中；
//   3. 设置页的说明不再手写（必须 import SHORTCUTS），防止实现与说明再次漂移；
//   4. 主进程注册的全局歌词热键与 SHORTCUTS 里的声明一致。
import { mkdir, readFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = process.cwd()
const dir = path.join(root, 'logs', '.shortcuts-verify')

await rm(dir, { recursive: true, force: true })
await mkdir(dir, { recursive: true })

const out = path.join(dir, 'shortcuts.mjs')
await build({
  entryPoints: [path.join(root, 'src/lib/shortcuts.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: out,
  logLevel: 'error',
})
const S = await import(pathToFileURL(out).href)

let failed = 0
const check = (name, fn) => {
  try {
    fn()
    console.log(`  ok  ${name}`)
  } catch (e) {
    failed++
    console.error(`FAIL  ${name} —— ${e.message}`)
  }
}
const checkAsync = async (name, fn) => {
  try {
    await fn()
    console.log(`  ok  ${name}`)
  } catch (e) {
    failed++
    console.error(`FAIL  ${name} —— ${e.message}`)
  }
}

const defs = S.SHORTCUTS
const byId = new Map(defs.map((d) => [d.id, d]))
const signature = (k) =>
  `${k.ctrl ? 'C' : ''}${k.alt ? 'A' : ''}${k.shift ? 'S' : ''}:${k.code}`

const eventFor = (k, overrides = {}) => ({
  code: k.code,
  ctrlKey: !!k.ctrl,
  altKey: !!k.alt,
  shiftKey: !!k.shift,
  metaKey: false,
  ...overrides,
})

console.log('\n[1] 定义完整性')

check('id 不重复', () => {
  const ids = new Set(defs.map((d) => d.id))
  if (ids.size !== defs.length) throw new Error(`重复 id：${defs.length} 条定义只有 ${ids.size} 个 id`)
})

check('除 Esc 外全部含修饰键', () => {
  for (const d of defs) {
    if (d.id === 'dismiss') continue
    for (const k of d.keys) {
      if (!k.ctrl && !k.alt && !k.shift) throw new Error(`${d.id} 仍是单键：${k.code}`)
    }
  }
})

check('同一作用域内键位不重复', () => {
  const seen = new Map()
  for (const d of defs) {
    if (d.systemGlobal) continue
    const scope = d.scope ?? 'global'
    for (const k of d.keys) {
      const sig = `${scope}|${signature(k)}`
      if (seen.has(sig)) throw new Error(`${seen.get(sig)} 与 ${d.id} 撞键：${sig}`)
      seen.set(sig, d.id)
    }
  }
})

check('桌面歌词是系统级全局热键（渲染层不再匹配）', () => {
  const lyric = byId.get('lyric')
  if (!lyric?.systemGlobal) throw new Error('lyric 没有标记 systemGlobal，会和主进程双触发')
  const k = lyric.keys[0]
  if (!(k.ctrl && k.shift && k.code === 'KeyL')) throw new Error('全局歌词键位不是 Ctrl+Shift+L')
})

console.log('\n[2] 匹配行为')

check('每条窗口内快捷键都能命中自身 id', () => {
  for (const d of defs) {
    if (d.systemGlobal) continue
    const scope = d.scope === 'queue' ? 'queue' : 'global'
    if (d.scope === 'dialog') continue
    for (const k of d.keys) {
      const hit = S.matchShortcut(eventFor(k), scope)
      if (hit !== d.id) throw new Error(`${d.id} 命中成 ${hit}`)
    }
  }
})

check('缺修饰键不命中（Ctrl+Shift+← 不会被当成 Ctrl+←）', () => {
  const seek = byId.get('seekBack')
  const k = seek.keys[0]
  if (S.matchShortcut(eventFor(k, { shiftKey: false }), 'global') !== null)
    throw new Error('少按 Shift 仍命中快退')
})

check('多余修饰键不命中（Ctrl+Shift+Alt+← 不误触快退）', () => {
  const k = byId.get('seekBack').keys[0]
  if (S.matchShortcut(eventFor(k, { altKey: true }), 'global') !== null)
    throw new Error('多按 Alt 仍命中快退')
})

check('队列键位只在 queue 作用域命中', () => {
  const k = byId.get('queueUp').keys[0]
  if (S.matchShortcut(eventFor(k), 'global') !== null) throw new Error('队列键在全局作用域也命中了')
  if (S.matchShortcut(eventFor(k), 'queue') !== 'queueUp') throw new Error('队列作用域未命中')
})

check('未定义组合返回 null（不吞系统快捷键）', () => {
  if (S.matchShortcut(eventFor({ code: 'KeyQ', ctrl: true, alt: true }), 'global') !== null)
    throw new Error('Ctrl+Alt+Q 被误认为快捷键')
})

console.log('\n[3] 输入焦点让位')

check('输入框/文本域/可编辑区/滑杆让位，按钮与普通容器不让位', () => {
  const base = (tag, extra = {}) => ({ tagName: tag, ...extra })
  if (!S.isEditableTarget(base('INPUT'))) throw new Error('INPUT 未让位')
  if (!S.isEditableTarget(base('TEXTAREA'))) throw new Error('TEXTAREA 未让位')
  if (!S.isEditableTarget(base('SELECT'))) throw new Error('SELECT 未让位')
  if (!S.isEditableTarget(base('DIV', { isContentEditable: true }))) throw new Error('可编辑区未让位')
  if (
    !S.isEditableTarget(base('DIV', { getAttribute: (n) => (n === 'role' ? 'slider' : null) }))
  )
    throw new Error('滑杆未让位')
  if (S.isEditableTarget(base('BUTTON'))) throw new Error('按钮不应再让位（字母键已全部组合化）')
  if (S.isEditableTarget(base('DIV'))) throw new Error('普通容器不应让位')
  if (S.isEditableTarget(null)) throw new Error('null 目标不应让位')
})

console.log('\n[4] 文案与实现同源')

await checkAsync('设置页从 SHORTCUTS 渲染，没有手写键位表', async () => {
  const file = await readFile(
    path.join(root, 'src/components/settings/ShortcutsSection.tsx'),
    'utf8',
  )
  if (!file.includes("from '../../lib/shortcuts'"))
    throw new Error('ShortcutsSection 没有 import lib/shortcuts')
  if (file.includes("keys: ['")) throw new Error('ShortcutsSection 又手写了 keys 表')
})

await checkAsync('主进程全局歌词热键与声明一致', async () => {
  const file = await readFile(path.join(root, 'electron/lyricWindow.ts'), 'utf8')
  if (!file.includes('CommandOrControl+Shift+L'))
    throw new Error('lyricWindow.ts 里找不到 CommandOrControl+Shift+L')
})

console.log('')
if (failed > 0) {
  console.error(`有 ${failed} 项未通过。`)
  process.exitCode = 1
} else {
  console.log(`全部 ${defs.length} 条定义、4 组契约通过。`)
}

await rm(dir, { recursive: true, force: true })
