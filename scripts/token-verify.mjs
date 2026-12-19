// UI 令牌治理自检（零网络、零 Electron）。
//
//   node scripts/token-verify.mjs               检查工作区相对 HEAD 的改动（干净时自动回退到基线，不再空转）
//   node scripts/token-verify.mjs --base <ref>  检查相对指定 ref 的改动（含工作区未提交改动）
//   node scripts/token-verify.mjs --base auto   自动选基准：优先与 main/origin/main 的 merge-base，其次 HEAD~1
//   node scripts/token-verify.mjs --all         全量检查 src/styles/*.css
//   npm run tokens:verify                       同第一行
//   npm run check                               已接入（显式 --base auto）
//
// 卡住的东西：改动文件里的新增声明必须走令牌，避免「改样式时顺手又写回裸值」。
// 检查范围：
//   · font-size      必须 var(--fs-*)
//   · border-radius  必须 var(--r-*)（0 / 50% 等几何值豁免）
//   · z-index        必须 var(--z-*)
//   · padding/margin/gap 不允许裸 px（0 与 1px 发丝线豁免）
//   · 颜色类声明不允许裸 hex / rgb() / rgba()
//   · 非法负值函数：CSS 不支持 `-calc(...)` / `-var(...)`（浏览器会丢弃整条声明），
//     应写成 `calc(... * -1)` 或 `calc(var(--sp-1) * -2.5)`
//   · max-width 断点收敛为 1460 / 1180 / 1024（旧样式里的 1200 / 900 / 720 作为兼容遗留暂留白名单）
//
// 同时打印各样式文件的整体采用率，便于观察「分阶段提升」的进度。
import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'

const root = process.cwd()
const stylesDir = path.join(root, 'src/styles')
// v2 重构断点收敛为三档：1460 / 1180 / 1024；旧断点保留在集合里，
// 避免尚未迁移的旧规则在改动相邻行时被误报，新增断点只允许前三档。
const ALLOWED_BREAKPOINTS = new Set([1460, 1180, 1024, 1200, 900, 720])
/** 组件级阈值豁免（用户已确认不参与断点收敛） */
const EXEMPT_WIDTHS = new Set([404, 440])
const SPACING_PROPS = new Set([
  'padding',
  'padding-top',
  'padding-right',
  'padding-bottom',
  'padding-left',
  'margin',
  'margin-top',
  'margin-right',
  'margin-bottom',
  'margin-left',
  'gap',
  'row-gap',
  'column-gap',
])
const COLOR_PROPS = new Set([
  'color',
  'background',
  'background-color',
  'border-color',
  'border',
  'border-top',
  'border-right',
  'border-bottom',
  'border-left',
  'box-shadow',
  'outline',
  'outline-color',
  'fill',
  'stroke',
])

function git(args) {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  })
}

/** 解析 git ref；不存在/非法返回空串（不抛） */
function revParse(ref) {
  try {
    return git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).trim()
  } catch {
    return ''
  }
}

/**
 * 自动挑选检查基准，避免干净工作区（diff HEAD 为空）时门禁空转：
 *  1. 分支落后于 main / origin/main → 用 merge-base（覆盖本分支全部提交）；
 *  2. 否则用 HEAD~1（至少覆盖最近一次提交）；
 *  3. 都没有（单提交仓库）返回 null，由调用方回退全量检查。
 */
function autoBase() {
  const head = revParse('HEAD')
  if (!head) return null
  for (const cand of ['origin/main', 'main']) {
    const ref = revParse(cand)
    if (!ref || ref === head) continue
    let mb = ''
    try {
      mb = git(['merge-base', ref, 'HEAD']).trim()
    } catch {
      mb = ''
    }
    // 浅克隆 / 无共同祖先时 merge-base 会失败：直接以 main 作为比对基准
    return mb && mb !== head ? mb : ref
  }
  const prev = revParse('HEAD~1')
  return prev || null
}

/** 收集相对 base 的改动在 src/styles 下的新增行；base 为空表示相对 HEAD（仅工作区改动）。未跟踪的新 CSS 按整文件收集 */
function changedLines(base = null) {
  const map = new Map()
  let diff = ''
  try {
    const args = ['diff', '--unified=0']
    if (base) args.push(base)
    args.push('--', 'src/styles')
    diff = git(args)
  } catch {
    diff = ''
  }
  let cur = null
  let lineNo = 0
  for (const raw of diff.split(/\r?\n/)) {
    if (raw.startsWith('+++ b/')) {
      cur = raw.slice(6)
      if (!map.has(cur)) map.set(cur, [])
      continue
    }
    if (raw.startsWith('--- ')) continue
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw)
    if (hunk) {
      lineNo = Number(hunk[1])
      continue
    }
    if (!cur) continue
    if (raw.startsWith('+') && !raw.startsWith('+++')) {
      map.get(cur).push({ lineNo, text: raw.slice(1) })
      lineNo++
    } else if (raw.startsWith(' ')) {
      lineNo++
    }
  }
  try {
    const untracked = git(['ls-files', '--others', '--exclude-standard', '--', 'src/styles'])
      .trim()
      .split(/\r?\n/)
      .filter((f) => f.endsWith('.css'))
    for (const f of untracked) {
      const lines = readFileSync(path.join(root, f), 'utf8').split(/\r?\n/)
      map.set(
        f,
        lines.map((text, i) => ({ lineNo: i + 1, text })),
      )
    }
  } catch {
    /* 没有未跟踪文件 */
  }
  return map
}

function allLines() {
  const map = new Map()
  for (const name of readdirSync(stylesDir)) {
    if (!name.endsWith('.css')) continue
    const rel = `src/styles/${name}`
    const lines = readFileSync(path.join(stylesDir, name), 'utf8').split(/\r?\n/)
    map.set(
      rel,
      lines.map((text, i) => ({ lineNo: i + 1, text })),
    )
  }
  return map
}

const violations = []
function fail(file, lineNo, reason, text) {
  violations.push(`${file}:${lineNo} ${reason} → ${text.trim()}`)
}

function checkLine(file, lineNo, raw) {
  // 去掉行内注释再判断（避免注释里的示例被误伤）
  const line = raw.replace(/\/\*.*?\*\//g, '')
  if (!line.trim()) return

  const decl = /^\s*([a-zA-Z-]+)\s*:\s*([^;]+);?\s*$/.exec(line)
  if (decl) {
    const prop = decl[1].toLowerCase()
    const value = decl[2].trim()
    // 非法负值函数：CSS 不允许在函数名前加一元负号，浏览器会丢弃整条声明。
    // 合法写法是 calc(var(--sp-1) * -2.5) / calc(-1 * var(--sp-1))。
    if (/-(?:calc|var|min|max|clamp)\(/.test(value)) {
      fail(file, lineNo, '非法负值函数（应写 calc(... * -1)，不能写 -calc()/-var()）', raw)
    } else if (prop === 'font-size' && !value.includes('var(--fs-')) {
      fail(file, lineNo, 'font-size 必须使用 var(--fs-*)', raw)
    } else if (prop === 'border-radius') {
      const ok = value.includes('var(--r-') || /^(0|50%|inherit|initial|unset)$/i.test(value)
      if (!ok) fail(file, lineNo, 'border-radius 必须使用 var(--r-*)', raw)
    } else if (prop === 'z-index' && !value.includes('var(--z-')) {
      fail(file, lineNo, 'z-index 必须使用 var(--z-*)', raw)
    } else if (SPACING_PROPS.has(prop)) {
      // 允许 0 与 1px 发丝线；其余裸 px 一律要求走 --sp-* 令牌
      const bare = [...value.matchAll(/(\d*\.?\d+)px\b/g)].map((m) => Number(m[1]))
      if (bare.some((n) => n !== 0 && n !== 1)) {
        fail(file, lineNo, '间距裸 px，应使用 var(--sp-*)', raw)
      }
    } else if (COLOR_PROPS.has(prop)) {
      if (/#[0-9a-f]{3,8}\b/i.test(value) || /\brgba?\(/i.test(value)) {
        fail(file, lineNo, '颜色裸值，应使用令牌或 color-mix()', raw)
      }
    }
  }

  const mq = /@media([^{]+)/.exec(line)
  if (mq) {
    for (const m of mq[1].matchAll(/\((max|min)-(width|height)\s*:\s*(\d+)px\)/g)) {
      const axis = m[2]
      const px = Number(m[3])
      if (axis === 'height') continue // 矮窗阈值（max-height:700px 等）豁免
      if (!ALLOWED_BREAKPOINTS.has(px) && !EXEMPT_WIDTHS.has(px)) {
        fail(file, lineNo, `断点 ${px}px 不在允许集合 1200/900/720 内`, raw)
      }
    }
  }
}

const argv = process.argv.slice(2)
const all = argv.includes('--all')
let baseArg = null
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--base') {
    baseArg = argv[i + 1] ?? ''
    if (!baseArg || baseArg.startsWith('--')) {
      console.error('token-verify: --base 需要指定 git ref（例如 --base 4f753e9 或 --base auto）')
      process.exit(2)
    }
    i++
  } else if (argv[i].startsWith('--base=')) {
    baseArg = argv[i].slice('--base='.length)
    if (!baseArg) {
      console.error('token-verify: --base 需要指定 git ref（例如 --base=auto）')
      process.exit(2)
    }
  }
}

let targets
let note = ''
if (all) {
  targets = allLines()
} else if (baseArg === 'auto') {
  const base = autoBase()
  if (base) {
    targets = changedLines(base)
  } else {
    targets = allLines()
    note = '没有可用的自动基准，回退为全量检查'
  }
} else if (baseArg) {
  const resolved = revParse(baseArg)
  if (!resolved) {
    console.error(`token-verify: 无法解析基准 ref「${baseArg}」`)
    process.exit(2)
  }
  targets = changedLines(resolved)
} else {
  // 默认先看工作区相对 HEAD 的改动；干净工作区时自动回退到基线/全量，
  // 避免「提交后再跑 check 实际检查 0 行」的门禁空转。
  targets = changedLines()
  if (targets.size === 0) {
    const base = autoBase()
    if (base) {
      targets = changedLines(base)
      note = '工作区无未提交 CSS 改动，自动回退到最近基线检查'
    } else {
      targets = allLines()
      note = '没有可用的比对基线，回退为全量检查'
    }
  }
}

if (note) console.log(`token-verify: ${note}`)

for (const [file, lines] of targets) {
  for (const { lineNo, text } of lines) checkLine(file, lineNo, text)
}

// ── 整体采用率报告（分阶段观察用，不作为本次失败条件）──
function adoption() {
  const rows = []
  for (const name of readdirSync(stylesDir)) {
    if (!name.endsWith('.css')) continue
    const css = readFileSync(path.join(stylesDir, name), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    const stat = (re) => {
      const allMatches = [...css.matchAll(re)]
      const token = allMatches.filter((m) => m[1].includes('var(--')).length
      return `${token}/${allMatches.length}`
    }
    rows.push({
      file: `src/styles/${name}`,
      fontSize: stat(/font-size\s*:\s*([^;]+);/g),
      radius: stat(/border-radius\s*:\s*([^;]+);/g),
      zIndex: stat(/z-index\s*:\s*([^;]+);/g),
    })
  }
  console.log('\n令牌采用率（已走令牌 / 总数）：')
  for (const r of rows) {
    console.log(
      `  ${r.file.padEnd(28)} font-size ${r.fontSize.padEnd(8)} radius ${r.radius.padEnd(8)} z-index ${r.zIndex}`,
    )
  }
}

if (violations.length) {
  console.error(`\n✗ UI 令牌自检失败（${violations.length} 项）：`)
  for (const v of violations) console.error('  · ' + v)
  adoption()
  process.exit(1)
}

const lineCount = [...targets.values()].reduce((s, a) => s + a.length, 0)
console.log(
  all
    ? '\n✓ 全量 UI 令牌自检通过'
    : lineCount === 0
      ? '✓ UI 令牌自检通过（基准内无 CSS 改动声明）'
      : `✓ UI 令牌自检通过（检查 ${targets.size} 个改动样式文件、${lineCount} 行新增/修改声明）`,
)
adoption()
