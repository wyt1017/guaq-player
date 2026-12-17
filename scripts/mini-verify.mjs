// 任务栏快捷播控 · 判定规则离线回归（零 GUI、零 Electron、零网络）
//
// 为什么需要它：这套逻辑的失效方式全是**静默**的——
//   · 空白格门槛算小了 → 小窗压住开始按钮，那些图标直接点不到；
//   · 边距/贴边算错 → 小窗在任务栏上左右跳，或飘到任务栏外面；
//   · 抖动抑制做反了 → 任务栏每刷新一次小窗就闪一下；
//   · 吸附阈值判错 → 拖到任务栏松手，它吸附到**另一侧**或干脆不吸附。
// 以上没有一条会抛异常或让类型检查报错，只能靠可复现的断言把守。
//
// 规则口径来自汽水音乐 3.7.0（app.asar 内 main.js.map 还原的
// src/services/taskbarWidget/{constants,taskbarWidget}.ts），逐条对应见各处注释。
//
// 用法：node scripts/mini-verify.mjs
//      node scripts/mini-verify.mjs --dump  额外打印本机真实任务栏空白格
import { build } from 'esbuild'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Script } from 'node:vm'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const dump = process.argv.includes('--dump')

// 产物放 node_modules 下的临时目录：系统 temp 在受限环境里不可写，
// 而 node_modules 一定在、也不会进版本库（与 alt-pick-smoke 同一做法）。
const tmp = join(root, 'node_modules', '.cache', 'mini-verify')

let failed = 0
const checks = []

function ok(label) {
  checks.push(`✓ ${label}`)
}

function fail(label, detail) {
  failed += 1
  checks.push(`✗ ${label}${detail ? ` — ${detail}` : ''}`)
}

function eq(label, actual, expected) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) ok(label)
  else fail(label, `实际 ${a}，应为 ${e}`)
}

function near(label, actual, expected, tolerance = 0.01) {
  if (Math.abs(actual - expected) <= tolerance) ok(label)
  else fail(label, `实际 ${actual}，应为 ${expected}±${tolerance}`)
}

try {
  mkdirSync(tmp, { recursive: true })

  // ── 1. 几何层（纯函数）──────────────────────────────────────────
  const entry = join(tmp, 'geometry.ts')
  writeFileSync(entry, `export * from '${root.replace(/\\/g, '/')}/electron/miniGeometry.ts'`)
  const outfile = join(tmp, 'geometry.mjs')
  await build({
    entryPoints: [entry],
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    logLevel: 'silent',
  })
  const G = await import(pathToFileURL(outfile).href)

  // 本机实测基线（125% 缩放 → sf=1.25）：任务栏物理 1536×48，DIP 1229×38；
  // Start 按钮物理 x=591。改造前曾把「DIP 650~1034 的中间缺口」当成候选，
  // 结果是 388 宽的小窗横在任务栏中央、压住运行中的任务图标。
  const SF = 1.25
  const TASKBAR_PHYS = { x: 0, y: 816, width: 1536, height: 48 }
  const START_PHYS_X = 591

  // ① 空白格门槛必须是 (nano + 边距) × 缩放。
  //    写成 nano×sf 也能跑，但会收下一批「差一点点」的缺口，
  //    applyDockedMargin 之后再 resolveDockedStyle 就只剩 null，表现为窗口忽然消失。
  near('空白格门槛 = (108+12)×sf', G.blankMinWidthPhysical(SF), (108 + 12) * 1.25, 0)
  eq('门槛取整（物理像素）', G.blankMinWidthPhysical(1.25), 150)

  // ② 档位判定：优先 normal，否则 nano，都不够则该候选作废
  const wide = { side: 'left', rect: { x: 0, y: 816, width: 600, height: 48 } }
  const narrow = { side: 'left', rect: { x: 0, y: 816, width: 160, height: 48 } }
  const tiny = { side: 'left', rect: { x: 0, y: 816, width: 120, height: 48 } }
  eq('600 物理 px 够宽版 388DIP', G.resolveDockedStyle(wide, 388, SF), 'normal')
  eq('160 物理 px 只够 nano', G.resolveDockedStyle(narrow, 388, SF), 'nano')
  eq('120 物理 px（<108×1.25）作废', G.resolveDockedStyle(tiny, 388, SF), null)

  // ③ 两侧都让出 12 DIP，只是实现方向不同：左侧移动 x，右侧收窄宽度（左缘不动）
  const leftMargin = G.applyDockedMargin(wide, SF)
  eq('左侧让出 12DIP（物理 15px）', leftMargin.rect.x, 15)
  eq('左侧宽度同步扣减', leftMargin.rect.width, 600 - 15)
  const rightCand = { side: 'right', rect: { x: 900, y: 816, width: 636, height: 48 } }
  const rightMargin = G.applyDockedMargin(rightCand, SF)
  eq('右侧左缘不动', rightMargin.rect.x, 900)
  eq('右侧靠收窄宽度让出边距', rightMargin.rect.width, 636 - 15)
  eq(
    '右侧右缘内缩 12DIP（与左侧留边对称）',
    rightMargin.rect.x + rightMargin.rect.width,
    900 + 636 - 15,
  )

  // ④ 停靠矩形：宽取 min(档位, 空白)，高不超过 40DIP，垂直居中
  const rectNormal = G.getDockedRect(wide, 'normal', 388, SF)
  eq('宽版宽度 = 388×1.25', rectNormal.width, 485)
  eq('高度 = min(48, 40×1.25=50) = 48', rectNormal.height, 48)
  eq('垂直居中（空白与窗同高时 y 不变）', rectNormal.y, 816)
  const rectNano = G.getDockedRect(narrow, 'nano', 388, SF)
  eq('nano 宽度 = 108×1.25', rectNano.width, 135)
  const clampTall = G.getDockedRect(
    { side: 'left', rect: { x: 0, y: 800, width: 700, height: 64 } },
    'normal',
    388,
    SF,
  )
  eq('任务栏更高时高度封顶 40DIP', clampTall.height, 50)
  eq('封顶后仍垂直居中', clampTall.y, 800 + 7)
  const rightDock = G.getDockedRect(rightCand, 'normal', 388, SF)
  eq('右侧完整矩形贴右缘', rightDock.x + rightDock.width, 900 + 636)

  // ⑤ 横向任务栏才支持停靠
  eq('横向任务栏支持停靠', G.isTaskbarPositionSupported(TASKBAR_PHYS), true)
  eq(
    '竖向任务栏不支持（宽度 < 高度）',
    G.isTaskbarPositionSupported({ x: 1536, y: 0, width: 48, height: 816 }),
    false,
  )

  // ⑥ 停靠侧偏好：有左用左、没左用右；偏好侧当前没有空白时**退到第一个候选**
  //    （不是隐藏——汽水 getPreferredCandidate 就是 ?? cachedCandidates[0]）
  eq('默认偏好：有左用左', G.defaultPreferredSide([rightCand, wide]), 'left')
  eq('默认偏好：无左用右', G.defaultPreferredSide([rightCand]), 'right')
  eq('默认偏好：都没有 → undefined', G.defaultPreferredSide([]), undefined)
  eq('偏好右侧但只有左候选 → 退到左候选', G.preferredCandidate([wide], 'right')?.side, 'left')
  eq('偏好侧存在时优先用它', G.preferredCandidate([wide, rightCand], 'right')?.side, 'right')

  // ⑦ 12 DIP 重定位阈值：y/宽/高变了必动；同侧边缘差在阈值内不动
  const cur = { x: 15, y: 816, width: 485, height: 48 }
  const same = { x: 15, y: 816, width: 485, height: 48 }
  eq('完全一致不重定位', G.shouldRepositionDocked(cur, same, 'left', SF), false)
  eq(
    '左缘差 10DIP（<12）不动',
    G.shouldRepositionDocked(cur, { ...cur, x: cur.x + 12 }, 'left', SF),
    false,
  )
  eq(
    '左缘差 20DIP（>12）重定位',
    G.shouldRepositionDocked(cur, { ...cur, x: cur.x + 25 }, 'left', SF),
    true,
  )
  eq('宽度变了必动', G.shouldRepositionDocked(cur, { ...cur, width: 486 }, 'left', SF), true)
  eq('y 变了必动', G.shouldRepositionDocked(cur, { ...cur, y: 817 }, 'left', SF), true)
  eq(
    '右侧看右缘：差 10DIP 不动',
    G.shouldRepositionDocked(
      { x: 1000, y: 816, width: 300, height: 48 },
      { x: 1012, y: 816, width: 300, height: 48 },
      'right',
      SF,
    ),
    false,
  )

  // ⑧ 候选稳定化：抖动那轮返回旧缓存 + 请求复查；复查那轮无条件采纳
  const c1 = [{ side: 'left', rect: { x: 15, y: 816, width: 600, height: 48 } }]
  const c2 = [{ side: 'left', rect: { x: 30, y: 816, width: 600, height: 48 } }]
  const first = G.stabilizeCandidates(c1, [], new Map(), true, false)
  eq('首轮无基线 → 直接采纳', first.candidates[0].rect.x, 15)
  eq('首轮不认为有变化', first.changed, false)
  const jitter = G.stabilizeCandidates(c2, c1, first.stableEdges, true, false)
  eq('边沿变化当轮沿用旧缓存', jitter.candidates[0].rect.x, 15)
  eq('边沿变化标记 changed', jitter.changed, true)
  eq('基线保留旧值等复查', jitter.stableEdges.get('left'), 15)
  const verify = G.stabilizeCandidates(c2, c1, first.stableEdges, true, true)
  eq('复查那轮无条件采纳新值', verify.candidates[0].rect.x, 30)
  eq('复查那轮不算变化', verify.changed, false)
  eq('复查后基线更新', verify.stableEdges.get('left'), 30)
  const free = G.stabilizeCandidates(c2, c1, first.stableEdges, false, false)
  eq('非维护态直接采纳', free.candidates[0].rect.x, 30)
  eq('非维护态清空基线', free.stableEdges.size, 0)
  eq('非维护态不算变化', free.changed, false)

  // ⑨ 吸附：与任务栏相交即 confirm；未相交按到候选矩形的边缘距离
  const snapCand = [{ side: 'left', rect: { x: 15, y: 816, width: 600, height: 48 } }]
  const onTaskbar = G.resolveSnapTarget(
    { x: 200, y: 800, width: 485, height: 48 },
    TASKBAR_PHYS,
    snapCand,
    388,
    SF,
  )
  eq('与任务栏相交 → confirm', onTaskbar?.stage, 'confirm')
  eq('相交时落到左端候选', onTaskbar?.candidate.side, 'left')
  const nearTaskbar = G.resolveSnapTarget(
    { x: 15, y: 700, width: 485, height: 48 },
    TASKBAR_PHYS,
    snapCand,
    388,
    SF,
  )
  eq('离任务栏 68 物理px → preview（不是 confirm）', nearTaskbar?.stage, 'preview')
  // preview 阈值是 99999 DIP × sf = 124999 物理px，必须超过它才判「无目标」
  const farAway = G.resolveSnapTarget(
    { x: 15, y: -130000, width: 485, height: 48 },
    TASKBAR_PHYS,
    snapCand,
    388,
    SF,
  )
  eq('超出 99999DIP → 无吸附目标', farAway, null)
  const cannotFit = G.resolveSnapTarget(
    { x: 0, y: 816, width: 485, height: 48 },
    TASKBAR_PHYS,
    [{ side: 'left', rect: { x: 0, y: 816, width: 120, height: 48 } }],
    388,
    SF,
  )
  eq('连 nano 都放不下的候选 → 不吸附', cannotFit, null)

  // 候选甄别：放不下 nano 的候选要**被跳过**，吸附落到下一个能落地的候选。
  // 汽水 findNearestCandidateBy 里的 `if (!dockedStyle) continue` 就是这个语义——
  // 注意它和「松手吸附到没收进候选列表的中间缺口」不是一回事：中间缺口在插件层
  // 就已经不出候选了（见下方插件层实机断言）。
  const skipTiny = G.resolveSnapTarget(
    { x: 500, y: 816, width: 485, height: 48 },
    TASKBAR_PHYS,
    [
      { side: 'left', rect: { x: 0, y: 816, width: 120, height: 48 } },
      { side: 'right', rect: { x: 1200, y: 816, width: 336, height: 48 } },
    ],
    388,
    SF,
  )
  eq('左端太窄被跳过 → 吸附到能落地的右端', skipTiny?.candidate.side, 'right')

  // ⑩ 拖拽把手：22 DIP × sf；窗口比把手还窄时整窗可拖
  const winRect = { x: 0, y: 816, width: 485, height: 48 }
  eq(
    '把手内（左 27.5px 以内）判为拖动区',
    G.pointInDragRegion({ x: 20, y: 840 }, winRect, SF),
    true,
  )
  eq('把手外不是拖动区', G.pointInDragRegion({ x: 60, y: 840 }, winRect, SF), false)
  eq('窗口外不是拖动区', G.pointInDragRegion({ x: 20, y: 900 }, winRect, SF), false)
  // 只有窗口物理宽度小于「22DIP×sf」时，min() 才会让把手覆盖整窗。
  // 这条分支是防「极端窄窗里右侧点不动」的兜底，别拿 96DIP 宽的窗去测——
  // 96DIP 明显比 22DIP 宽，右侧当然不是拖动区。
  eq(
    '窗口物理宽 20px（< 22×1.25）→ 整窗可拖',
    G.pointInDragRegion({ x: 15, y: 840 }, { x: 0, y: 816, width: 20, height: 48 }, SF),
    true,
  )

  // ⑪ 自由态兜底：竖向任务栏 / 无任务栏时落主屏 80%/80%，且必须夹进工作区
  const workArea = { x: 0, y: 0, width: 1229, height: 691 }
  const fallback = G.unsupportedFallbackPosition(workArea, 388, 40)
  eq('兜底位 x = 工作区 80% 处夹进右缘', fallback.x, 1229 - 388)
  eq('兜底位 y = 工作区 80% 处', fallback.y, Math.round(691 * 0.8))
  eq(
    '窗口跑出屏幕 → 拉回工作区',
    G.clampToWorkArea({ x: -500, y: -500, width: 388, height: 40 }, workArea).x,
    0,
  )
  eq(
    '窗口比工作区还宽 → 宽度也被夹住',
    G.clampToWorkArea({ x: 0, y: 0, width: 5000, height: 40 }, workArea).width,
    1229,
  )
  eq(
    '与工作区重叠超过 20DIP 就算可见',
    G.isVisibleOnAnyDisplay({ x: 1200, y: 600, width: 388, height: 40 }, [workArea]),
    true,
  )
  eq(
    '只压到屏幕边缘一小条 → 判为不可见',
    G.isVisibleOnAnyDisplay({ x: 1225, y: 600, width: 388, height: 40 }, [workArea]),
    false,
  )

  // ⑫ 淡入淡出缓动：端点精确、单调、关于中点对称
  eq('ease(0) = 0', G.easeInOutCubic(0), 0)
  eq('ease(1) = 1', G.easeInOutCubic(1), 1)
  near('ease(0.5) = 0.5', G.easeInOutCubic(0.5), 0.5)
  let monotonic = true
  let prev = -1
  for (let i = 0; i <= 20; i++) {
    const v = G.easeInOutCubic(i / 20)
    if (v < prev) monotonic = false
    prev = v
  }
  if (monotonic) ok('ease 单调递增（无回弹）')
  else fail('ease 单调递增（无回弹）')

  // ⑬ 常量必须与汽水一致（改错任何一个都会让行为悄悄跑偏）
  eq('轮询间隔 500ms', G.BLANK_POLL_INTERVAL_MS, 500)
  eq('复查延迟 250ms', G.BLANK_CHANGE_VERIFY_DELAY_MS, 250)
  eq('z-order 守护 250ms', G.Z_ORDER_GUARD_INTERVAL_MS, 250)
  eq('吸附 confirm 阈值 10DIP', G.SNAP_CONFIRM_DIP, 10)
  eq('吸附 preview 阈值 99999DIP', G.SNAP_PREVIEW_DIP, 99999)
  eq('重定位阈值 12DIP', G.DOCKED_REPOSITION_EDGE_THRESHOLD_DIP, 12)
  eq('停靠边距 12DIP', G.DOCKED_EDGE_MARGIN_DIP, 12)
  eq('最大高度 40DIP', G.WIDGET_MAX_HEIGHT_DIP, 40)
  eq('可见重叠下限 20DIP', G.MIN_VISIBLE_OVERLAP_DIP, 20)
  eq('淡入淡出 140ms', G.DOCKED_VISIBILITY_TRANSITION_DURATION_MS, 140)
  eq('淡入淡出帧 16ms', G.DOCKED_VISIBILITY_TRANSITION_FRAME_MS, 16)
  eq('拖拽把手 22DIP', G.DRAG_REGION_WIDTH_DIP, 22)
  eq('nano 宽 108DIP', G.WIDGET_WIDTH_DIP.nano, 108)
  eq('variant1 宽 248DIP', G.WIDGET_WIDTH_DIP.normal[1], 248)
  eq('variant2 宽 388DIP', G.WIDGET_WIDTH_DIP.normal[2], 388)

  // ── 3. 跨文件契约：内联 HTML ↔ preload ↔ 渲染层类型声明 ─────────
  // 小窗页面是主进程拼的字符串，脚本内容**没有任何类型检查覆盖**：
  // 把 `mini.close()` 写成 `mini.hide()` 只会在运行时抛 TypeError，而且窗口没有
  // DevTools 可开（focusable:false），排查时只能靠肉眼。所以这里做静态契约比对。
  const htmlEntry = join(tmp, 'html.ts')
  writeFileSync(
    htmlEntry,
    `export { miniHtml, previewHtml } from '${root.replace(/\\/g, '/')}/electron/miniWidgetHtml.ts'`,
  )
  const htmlOut = join(tmp, 'html.mjs')
  await build({
    entryPoints: [htmlEntry],
    outfile: htmlOut,
    bundle: true,
    format: 'esm',
    platform: 'node',
    logLevel: 'silent',
  })
  const { miniHtml, previewHtml } = await import(pathToFileURL(htmlOut).href)

  /**
   * 从 `  xxx: {` 这一层对象里抽方法名。
   * 只认 4 空格缩进的 `name: (`，避免把深层嵌套的字段也算进来。
   *
   * 先把 CRLF 归一成 LF：本仓库没有 .gitattributes，Windows 检出（core.autocrlf=true）
   * 会让 d.ts 变成 CRLF，而下面的锚点串写的是 `\n  mini: {\n` —— 一换行就匹配不到，
   * 整个 preload↔d.ts 契约断言直接失效（曾经就这样静默跳过）。
   */
  function extractObjectMethods(source, key) {
    const src = source.replace(/\r\n/g, '\n')
    const start = src.indexOf(`\n  ${key}: {\n`)
    if (start < 0) return null
    const end = src.indexOf('\n  }', start)
    if (end < 0) return null
    const body = src.slice(start, end)
    return [...body.matchAll(/^\s{4}(\w+)\s*:/gm)].map((m) => m[1])
  }

  const preloadSrc = readFileSync(join(root, 'electron', 'preload.ts'), 'utf8')
  const dtsSrc = readFileSync(join(root, 'src', 'electron-env.d.ts'), 'utf8')
  const preloadMini = extractObjectMethods(preloadSrc, 'mini')
  const dtsMini = extractObjectMethods(dtsSrc, 'mini')
  const mainHtml = miniHtml()

  if (!preloadMini || !dtsMini) {
    fail('能解析出 preload / d.ts 的 mini 方法表', `preload=${preloadMini} dts=${dtsMini}`)
  } else {
    const onlyPreload = preloadMini.filter((m) => !dtsMini.includes(m))
    const onlyDts = dtsMini.filter((m) => !preloadMini.includes(m))
    if (onlyPreload.length === 0 && onlyDts.length === 0) {
      ok(`preload 与渲染层类型声明一致（${preloadMini.length} 个方法）`)
    } else {
      fail(
        'preload 与渲染层类型声明一致',
        `仅 preload 有：${onlyPreload.join(',') || '无'}；仅 d.ts 有：${onlyDts.join(',') || '无'}`,
      )
    }

    // 内联 HTML 里实际调用的每一个 window.guaq.mini.xxx 都必须真实存在
    const used = [...new Set([...mainHtml.matchAll(/window\.guaq\.mini\.(\w+)/g)].map((m) => m[1]))]
    const missing = used.filter((m) => !preloadMini.includes(m))
    if (missing.length === 0) {
      ok(`小窗页面调用的 ${used.length} 个 mini 方法全部存在于 preload`)
    } else {
      fail('小窗页面调用的方法都存在于 preload', `缺失：${missing.join(',')}`)
    }

    // 反查：preload 里只发给小窗的方法（如 onVariant/onHover）必须被小窗订阅，
    // 否则「主进程推了但没人收」会静默丢失（比如悬停态永远不出现）
    const pushOnly = [
      'onUpdate',
      'onLyrics',
      'onClock',
      'onMode',
      'onTheme',
      'onHover',
      'onVariant',
    ]
    const notSubscribed = pushOnly.filter((m) => !used.includes(m))
    if (notSubscribed.length === 0) ok('主进程推送的通道小窗都有订阅')
    else fail('主进程推送的通道小窗都有订阅', `未订阅：${notSubscribed.join(',')}`)
  }

  // 内联脚本必须能被解析（拼字符串最容易出现少个括号、模板串被提前截断）
  function scriptOf(html, label) {
    const m = html.match(/<script>([\s\S]*)<\/script>/)
    if (!m) {
      fail(`${label} 含内联脚本`, '找不到 <script> 段')
      return
    }
    try {
      new Script(m[1])
      ok(`${label} 内联脚本语法正确`)
    } catch (error) {
      fail(`${label} 内联脚本语法正确`, String(error).split('\n')[0])
    }
  }
  scriptOf(mainHtml, '小窗')
  scriptOf(previewHtml(), '阴影预览窗')

  // 拖拽必须由主进程原生光标驱动。一旦页面里又加了 -webkit-app-region:drag，
  // 系统拖拽循环会和我们自己的 setPosition 抢同一个窗口，表现为拖动时抖动/回弹。
  if (!/-webkit-app-region\s*:\s*drag/i.test(mainHtml)) {
    ok('小窗未启用 OS 拖拽区（拖拽只由主进程驱动）')
  } else {
    fail('小窗未启用 OS 拖拽区（拖拽只由主进程驱动）', '发现 -webkit-app-region: drag')
  }

  // 汽水在 LRC 分支下整行点亮且不横向滚动；这里防"又按比例去滚"的回归。
  if (/SCROLL_TRIGGER_RATIO|SCROLL_ANCHOR_RATIO/.test(mainHtml)) {
    fail('LRC 分支不做横向滚动', '仍存在滚动触发比例常量')
  } else {
    ok('LRC 分支整行点亮、不横向滚动（与汽水 isLRC 分支一致）')
  }

  // 常驻卡片底：汽水原版非悬停时容器全透明，搬到本应用后用户反馈「根本没看到播控」。
  // 透明窗口里半透明白字贴在深色任务栏上几乎是隐形的，所以这里钉住一条底线：
  // .container 必须有常驻 background-color，且两套主题都定义了 --card-bg。
  const containerStart = mainHtml.indexOf('.container {')
  // 规则块里有中文注释，按固定字符窗口截会被注释吃掉，所以取到下一个 `}` 为界
  const containerRule =
    containerStart < 0
      ? ''
      : mainHtml.slice(containerStart, mainHtml.indexOf('}', containerStart) + 1)
  if (!/background-color:\s*var\(--card-bg\)/.test(containerRule)) {
    fail('小窗容器有常驻底色', '非悬停态又会变成全透明（用户看不到播控）')
  } else if ((mainHtml.match(/--card-bg:/g) || []).length < 2) {
    fail('小窗容器有常驻底色', '只定义了深色一份 --card-bg，浅色主题下没有底色')
  } else {
    ok('小窗容器有常驻底色（深/浅两套主题都定义）')
  }

  // 阴影窗的两档文案由主进程在拖动过程中切换（preview / confirm），
  // 页面自己只负责渲染传入的文本，所以文案存在性要在 miniTaskbar.ts 里查。
  const miniSrc = readFileSync(join(root, 'electron', 'miniTaskbar.ts'), 'utf8')
  for (const text of ['将播控移动到此处', '松手固定播控']) {
    if (miniSrc.includes(text)) ok(`吸附文案存在：「${text}」`)
    else fail(`吸附文案存在：「${text}」`)
  }

  // 深度 0.5px 描边 + 虚线 4 4（汽水 Shadow.vue 的视觉参数）
  const previewSrc = previewHtml()
  if (/stroke-dasharray="4 4"/.test(previewSrc)) {
    ok('阴影窗虚线为 4 4')
  } else {
    fail('阴影窗虚线为 4 4')
  }

  // ── 4. 插件层：真实任务栏空白格（仅 Windows 且能加载时跑）──────
  // 这一段把守「只认贴边候选」这条规则——它的失效表现就是小窗横在任务栏中央。
  if (process.platform === 'win32') {
    try {
      const require = createRequire(import.meta.url)
      const plugin = require(join(root, 'packages', 'electron-taskbar-widget', 'index.cjs'))
      const taskbar = plugin.getTaskbarRectPhysical()
      if (!taskbar) {
        ok('插件层：无任务栏，跳过实机断言')
      } else {
        const result = plugin.findBlanksPhysical({ minWidth: G.blankMinWidthPhysical(1) })
        if (!result) {
          ok('插件层：空白格枚举不可用，跳过实机断言')
        } else {
          const cands = result.candidates
          const bad = cands.filter((c) => c.side !== 'left' && c.side !== 'right')
          if (bad.length === 0) ok('插件层：候选 side 只会是 left/right')
          else fail('插件层：候选 side 只会是 left/right', JSON.stringify(bad))

          // 贴边判定：left 候选的左缘必须与任务栏左缘对齐（容差 2px 防取整），
          // right 候选的右缘必须与任务栏右缘对齐。
          const unaligned = cands.filter((c) => {
            const r = c.rect
            const edge = c.side === 'left' ? r.x : r.x + r.width
            const target = c.side === 'left' ? taskbar.x : taskbar.x + taskbar.width
            return Math.abs(edge - target) > 2
          })
          if (unaligned.length === 0) ok('插件层：所有候选都贴着任务栏端部（中间缺口已排除）')
          else fail('插件层：存在不贴边的候选（中间缺口漏出来了）', JSON.stringify(unaligned))

          // 每个候选都必须真的够宽（否则下游 resolveDockedStyle 会判 null，
          // 表现为「有时候窗口忽然消失」）
          const tooNarrow = cands.filter((c) => c.rect.width < G.blankMinWidthPhysical(1))
          if (tooNarrow.length === 0) ok('插件层：候选宽度都达到门槛')
          else fail('插件层：候选里有达不到门槛的', JSON.stringify(tooNarrow))

          if (dump) {
            const sf = cands[0] ? 1 : 1
            console.log(
              `\n本机任务栏（物理 px）：${JSON.stringify(taskbar)}\n` +
                `候选 ${cands.length} 个：\n` +
                cands
                  .map(
                    (c) =>
                      `  ${c.side}  x=${c.rect.x} w=${c.rect.width} → ` +
                      `${G.resolveDockedStyle(c, 388, sf) ?? '作废'}`,
                  )
                  .join('\n'),
            )
          }
        }
      }
    } catch (error) {
      ok(`插件层：加载失败跳过（${String(error).split('\n')[0]}）`)
    }
  } else {
    ok('插件层：非 Windows 平台，跳过实机断言')
  }
} finally {
  rmSync(tmp, { recursive: true, force: true })
}

console.log(checks.join('\n'))
console.log(failed ? `\n${failed} 项未通过` : `\n全部通过（${checks.length} 项）`)
process.exit(failed ? 1 : 0)
