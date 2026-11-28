// 任务栏快捷播控 · 真实窗口冒烟（需要真实桌面会话，约 3 秒）
//
// 为什么必须有它：miniGeometry 的自检只能证明「算得对」，证明不了「窗口真的停在
// 任务栏里、真的可见」。这两件事之间的落差正是本项目最容易踩的坑——
// setBounds 传 DIP 而候选是物理像素、窗口 NOACTIVATE 导致 show 了却看不见、
// 停靠态靠 opacity 淡入而淡入没跑完就 return……全都只有开真窗口才暴露。
//
// 它与 dev:desktop 的区别（也是它存在的理由）：
//   · **不抢单实例锁**，可以和你正在跑的开发实例并存，不会把主界面顶掉；
//   · userData 指到临时目录，不写你的真实偏好；
//   · 只活 3 秒，打印几何/可见性后自己退出。
//
// 用法：npm run mini:smoke
//      npm run mini:smoke -- --keep   跑完不退出（手动看任务栏效果，Ctrl+C 结束）
import { build } from 'esbuild'
import { spawn } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const keep = process.argv.includes('--keep')
// --bg=#FF0000 把页面刷成不透明纯色：用来区分「窗口没被合成」与「内容太淡看不见」。
// 屏幕上出现色条 = 合成正常；仍是原样 = 窗口根本没画出来。
const bgArg = process.argv.find((a) => a.startsWith('--bg='))
const bg = bgArg ? bgArg.slice('--bg='.length) : ''
const tmp = join(root, 'node_modules', '.cache', 'mini-smoke')
const userData = join(tmp, 'userdata')

rmSync(tmp, { recursive: true, force: true })
mkdirSync(userData, { recursive: true })

const outfile = join(root, 'dist-electron', 'mini-smoke.cjs')
// 必须打进 dist-electron：PRELOAD 是 `join(__dirname, 'preload.cjs')`，
// 放在别处会让 preload 静默加载失败（窗口照样显示、按钮全死），
// 第一版就是这么把「假阳性」当成产品 bug 的。
await build({
  entryPoints: [join(root, 'scripts', 'mini-window-smoke-entry.mjs')],
  outfile,
  bundle: true,
  format: 'cjs',
  platform: 'node',
  external: ['electron', 'koffi'],
  logLevel: 'silent',
})

const require = createRequire(import.meta.url)
const electronBin = require('electron')

function run(extraArgs, resolveOnReport = false) {
  return new Promise((resolve) => {
    const child = spawn(electronBin, [outfile, ...extraArgs], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: false,
      env: {
        ...process.env,
        MINI_SMOKE_USERDATA: userData,
        MINI_SMOKE_KEEP: keep ? '1' : '0',
        MINI_SMOKE_SHOT: join(tmp, 'widget.png'),
        MINI_SMOKE_BG: bg,
      },
    })
    let out = ''
    let err = ''
    let settled = false
    child.stdout.on('data', (d) => {
      out += String(d)
      // keep 模式下子进程不会自己退出，拿到报告就先把控制权还给主脚本，
      // 否则 `await run()` 会永远挂着（这就是上一版 --keep 什么都不输出的原因）。
      if (resolveOnReport && !settled && out.includes('[mini-smoke]')) {
        settled = true
        resolve({ code: 0, out, err, child })
      }
    })
    child.stderr.on('data', (d) => {
      err += String(d)
    })
    child.on('exit', (code) => {
      if (settled) return
      settled = true
      resolve({ code, out, err, child })
    })
  })
}

const firstArgs = keep ? ['--no-sandbox'] : []
let result = await run(firstArgs, keep)
// 受限环境（部分 Windows 显卡/策略）下 Chromium 沙箱起不来，退出码 0x80000003。
// 与 dev-desktop.mjs 同一套兜底：带 --no-sandbox 重试一次。
if (!keep && result.code !== 0 && !result.out.includes('[mini-smoke]')) {
  result = await run(['--no-sandbox', '--disable-gpu'])
}

const line = result.out.split('\n').find((l) => l.includes('[mini-smoke]'))
// 页面位图留一份在 logs/：窗口「显示成功但屏幕上一片黑」时，这张图是唯一能
// 区分「CSS 画成黑」与「窗口合成没输出」的证据。
const shot = join(tmp, 'widget.png')
if (existsSync(shot)) {
  const keepShot = join(root, 'logs', 'mini-widget.png')
  copyFileSync(shot, keepShot)
  console.log(`\n页面位图：${keepShot}`)
}
if (line) {
  const json = line.slice(line.indexOf('[mini-smoke]') + '[mini-smoke]'.length).trim()
  try {
    const r = JSON.parse(json)
    console.log('\n真实窗口实测：')
    console.log(`  任务栏（物理）：${JSON.stringify(r.taskbarPhysical)}`)
    console.log(`  候选数 ${r.candidates.length}：${JSON.stringify(r.candidates)}`)
    console.log(`  状态 ${r.widgetState} / 档位 ${r.dockedStyle}`)
    console.log(`  窗口（DIP）：${JSON.stringify(r.windowBoundsDip)}`)
    console.log(`  窗口（物理）：${JSON.stringify(r.windowPhysical)}`)
    console.log(`  可见 ${r.windowVisible} · 不透明度 ${r.windowOpacity}`)
    if (r.probe) {
      console.log(
        `  页面探针：bridge=${r.probe.hasBridge} mini=${r.probe.hasMini} ` +
          `variant=${r.probe.variant} theme=${r.probe.theme} mode=${r.probe.mode} ` +
          `body=${r.probe.bodyW}x${r.probe.bodyH} title="${r.probe.title}" ` +
          `图标=${r.probe.playIcon} 歌词节点=${r.probe.lyricNode}`,
      )
      for (const b of r.probe.boxes || []) {
        console.log(
          `    ${b.sel.padEnd(16)} ${String(b.x).padStart(4)},${String(b.y).padStart(3)} ` +
            `${b.w}x${b.h} display=${b.display} opacity=${b.opacity} color=${b.color} text="${b.text}"`,
        )
      }
    } else if (r.probeError) {
      console.log(`  页面探针失败：${r.probeError}`)
    }

    const problems = []
    if (!r.taskbarPhysical) problems.push('拿不到任务栏矩形')
    if (r.widgetState === 'docked' && r.candidates.length === 0) problems.push('停靠态却没有候选')
    if (!r.windowVisible) problems.push('窗口不可见（show 没生效或淡入中断）')
    if (r.windowOpacity !== null && r.windowOpacity < 0.99)
      problems.push(`淡入未完成（${r.windowOpacity}）`)
    // preload 没注入 = 界面看着正常但按钮全死，属于最隐蔽的一类失效
    if (!r.probe) problems.push(`页面探针没跑起来${r.probeError ? `：${r.probeError}` : ''}`)
    else {
      if (!r.probe.hasBridge || !r.probe.hasMini) problems.push('preload 未注入 window.guaq.mini')
      if (!r.probe.playIcon) problems.push('播放按钮图标没渲染（内联脚本没跑完）')
      if (!r.probe.lyricNode) problems.push('歌词节点缺失（HTML 结构没对上）')
      if (r.probe.variant !== '2') problems.push(`档位未下发（data-variant=${r.probe.variant}）`)
      if (!r.probe.theme) problems.push('主题未下发（data-theme 为空）')
      const required = [
        'command',
        'onUpdate',
        'onLyrics',
        'onClock',
        'onHover',
        'onVariant',
        'close',
      ]
      const missing = required.filter((m) => !(r.probe.methods || []).includes(m))
      if (missing.length) problems.push(`bridge 缺方法：${missing.join(',')}`)
    }
    if (r.windowPhysical && r.taskbarPhysical) {
      const w = r.windowPhysical
      const t = r.taskbarPhysical
      // 停靠态必须落在任务栏带内（垂直方向被任务栏包含），且水平方向不越出屏幕
      const insideVertically = w.y >= t.y - 2 && w.y + w.height <= t.y + t.height + 2
      if (r.widgetState === 'docked' && !insideVertically) {
        problems.push(
          `窗口没落在任务栏带内：窗 y=${w.y}..${w.y + w.height}，任务栏 y=${t.y}..${t.y + t.height}`,
        )
      }
      if (w.width > 1000) problems.push(`窗口宽度异常（${w.width}），可能没被 setBounds 收敛`)
    }
    if (problems.length) {
      console.log(`\n✗ ${problems.join('\n✗ ')}`)
      result.code = result.code || 1
    } else {
      console.log('\n✓ 窗口已按任务栏空白格落位且可见')
    }
  } catch (e) {
    console.log(`\n✗ 报告解析失败：${String(e)}`)
    result.code = 1
  }
} else {
  console.log('\n✗ 没有拿到报告')
  console.log(`退出码 ${result.code}`)
  if (result.err.trim())
    console.log(`stderr:\n${result.err.trim().split('\n').slice(-12).join('\n')}`)
  if (result.out.trim())
    console.log(`stdout:\n${result.out.trim().split('\n').slice(-12).join('\n')}`)
}

if (!keep) {
  rmSync(tmp, { recursive: true, force: true })
  rmSync(outfile, { force: true })
  process.exit(result.code ?? 0)
}
// --keep：窗口留在屏幕上供肉眼确认。主脚本不退出，Ctrl+C 结束。
console.log('\n窗口已保留（Ctrl+C 结束）。观察任务栏左端/右上角是否出现播控。')
await new Promise(() => {})
