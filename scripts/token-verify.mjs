// UI 令牌治理自检（零网络、零 Electron）。
//
//   node scripts/token-verify.mjs            检查本次改动新增/修改的 CSS 声明
//   node scripts/token-verify.mjs --all      全量检查 src/styles/*.css（分阶段治理用，当前预期有遗留）
//   npm run tokens:verify                    同第一行（已接入 npm run check）
//
// 卡住的东西：改动文件里的新增声明必须走令牌，避免「改样式时顺手又写回裸值」。
// 检查范围：
//   · font-size      必须 var(--fs-*)
//   · border-radius  必须 var(--r-*)（0 / 50% 等几何值豁免）
//   · z-index        必须 var(--z-*)
//   · padding/margin/gap 不允许裸 px（0 与 1px 发丝线豁免）
//   · 颜色类声明不允许裸 hex / rgb() / rgba()
//   · max-width 断点只允许 1200 / 900 / 720；max-height（矮窗）与组件级阈值豁免
//
// 同时打印各样式文件的整体采用率，便于观察「分阶段提升」的进度。
import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'

const root = process.cwd()
const stylesDir = path.join(root, 'src/styles')
const ALLOWED_BREAKPOINTS = new Set([1200, 900, 720])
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

/** 收集本次改动（相对 HEAD）在 src/styles 下的新增行；未跟踪的新 CSS 文件按整文件收集 */
function changedLines() {
  const map = new Map()
  let diff = ''
  try {
    diff = git(['diff', '--unified=0', 'HEAD', '--', 'src/styles'])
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
    if (prop === 'font-size' && !value.includes('var(--fs-')) {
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

const all = process.argv.includes('--all')
const targets = all ? allLines() : changedLines()

if (!all && targets.size === 0) {
  console.log('token-verify: 本次没有改动 src/styles 下的 CSS，跳过')
}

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

console.log(
  all
    ? '\n✓ 全量 UI 令牌自检通过'
    : `✓ UI 令牌自检通过（检查 ${targets.size} 个改动样式文件、${[...targets.values()].reduce((s, a) => s + a.length, 0)} 行新增/修改声明）`,
)
adoption()
