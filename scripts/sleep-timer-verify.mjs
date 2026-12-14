// 睡眠定时验证：把 src/hooks/useSleepTimer.ts 搬进 Node，用可控时钟驱动，
// 断言「渐降曲线 / 到点暂停 / 恢复原音量 / 用户手动调音量时让位 / 取消」这几条。
//
// 为什么需要它：渐降是**随时间变化**的行为，静态读代码看不出「到点有没有恢复音量」
// 「用户手动调音量后会不会被继续压」这类问题——而这两条恰好是最容易写错、
// 且写错后用户第二天才会发现（没声音 / 音量莫名变小）的。
//
// 用法：node scripts/sleep-timer-verify.mjs      （或 npm run sleep:verify）
import { build } from 'esbuild'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

// ── 打包：真实 useSleepTimer + 引擎换成可控桩 ──
const MOCKS = {
  'mock:engine': `
    export function getVolume() { return globalThis.__volume }
    export function setVolumeTransient(v) {
      globalThis.__volume = v
      globalThis.__calls.push({ fn: 'setVolumeTransient', v })
    }
    export function pause() { globalThis.__calls.push({ fn: 'pause' }) }
  `,
}

const ROUTES = {
  'src/hooks/player/engine': 'mock:engine',
}

const stubPlugin = {
  name: 'stub',
  setup(b) {
    b.onResolve({ filter: /.*/ }, (args) => {
      const p = args.path.replace(/\\/g, '/')
      if (p.startsWith('mock:')) return { path: p, namespace: 'mock' }
      if (args.namespace !== 'file' && args.namespace !== '') return null
      const abs = join(args.resolveDir || process.cwd(), p).replace(/\\/g, '/')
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
const outfile = join(dir, 'sleep-timer.mjs')
await build({
  entryPoints: ['src/hooks/useSleepTimer.ts'],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node18',
  plugins: [stubPlugin],
  logLevel: 'silent',
  outfile,
})

// ── 可控时钟 ──
const realNow = Date.now
const realSetInterval = globalThis.setInterval
const realClearInterval = globalThis.clearInterval

let fakeNow = 1_000_000_000_000
let tickFn = null
let intervalCleared = false

Date.now = () => fakeNow
globalThis.setInterval = (fn) => {
  tickFn = fn
  intervalCleared = false
  return 1
}
globalThis.clearInterval = () => {
  intervalCleared = true
  tickFn = null
}

globalThis.__volume = 0.8
globalThis.__calls = []

const mod = await import(pathToFileURL(outfile).href)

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

/** 推进秒数并按 1Hz 逐秒 tick（与真实 setInterval 同频） */
function advance(seconds) {
  for (let i = 0; i < seconds; i++) {
    fakeNow += 1000
    tickFn?.()
  }
}

function reset(volume = 0.8) {
  mod.cancelSleepTimer()
  globalThis.__volume = volume
  globalThis.__calls = []
  fakeNow = 1_000_000_000_000
}

console.log('睡眠定时')

// 1) 设定后状态
reset()
mod.setSleepTimer(1)
let s = mod.getSleepTimer()
check('设定 1 分钟后 active=true', s.active === true)
check('剩余约 60 秒', s.remaining === 60, `实际 ${s.remaining}`)
check('未到渐降窗口时不动音量', globalThis.__volume === 0.8, `实际 ${globalThis.__volume}`)

// 2) 进入渐降窗口（剩 30 秒）后开始压音量
advance(31) // 剩 29 秒
s = mod.getSleepTimer()
check('剩 29 秒时仍在渐降窗口', s.active === true && s.remaining === 29, `实际 ${s.remaining}`)
check('进入窗口后音量已被压低', globalThis.__volume < 0.8, `实际 ${globalThis.__volume}`)
const v29 = globalThis.__volume
check('渐降按比例：剩 29/30 → 约 0.773', Math.abs(v29 - 0.8 * (29 / 30)) < 0.01, `实际 ${v29}`)

// 3) 越接近 0 越小（单调下降）
advance(20) // 剩 9 秒
const v9 = globalThis.__volume
check('单调下降：剩 9 秒时更小', v9 < v29, `v29=${v29} v9=${v9}`)
check('渐降按比例：剩 9/30 → 约 0.24', Math.abs(v9 - 0.8 * (9 / 30)) < 0.01, `实际 ${v9}`)

// 4) 到点：恢复原音量 + 暂停 + 状态复位
advance(10)
s = mod.getSleepTimer()
check('到点后 active=false', s.active === false)
check('到点后 remaining 归零', s.remaining === 0)
check(
  '到点后音量恢复为原值 0.8',
  Math.abs(globalThis.__volume - 0.8) < 1e-9,
  `实际 ${globalThis.__volume}`,
)
check(
  '到点调用了 pause()',
  globalThis.__calls.some((c) => c.fn === 'pause'),
)
check('到点后定时器已清', intervalCleared === true)
// 顺序：最后一次写音量（恢复）必须早于 pause
const lastVol = globalThis.__calls.map((c) => c.fn).lastIndexOf('setVolumeTransient')
const pauseIdx = globalThis.__calls.map((c) => c.fn).indexOf('pause')
check(
  '恢复音量发生在 pause 之前',
  lastVol >= 0 && lastVol < pauseIdx,
  `vol=${lastVol} pause=${pauseIdx}`,
)

// 5) 渐降期间用户手动调音量：停止渐降，定时继续
reset()
mod.setSleepTimer(1)
advance(35) // 剩 25 秒，已在渐降中
check('渐降中音量已被压低', globalThis.__volume < 0.8)
globalThis.__volume = 0.5 // 模拟用户手动 setVolume
advance(1) // 剩 24 秒
check(
  '用户手动调音量后不再被压',
  Math.abs(globalThis.__volume - 0.5) < 1e-9,
  `实际 ${globalThis.__volume}`,
)
advance(5) // 剩 19 秒
check(
  '后续 tick 仍不压音量',
  Math.abs(globalThis.__volume - 0.5) < 1e-9,
  `实际 ${globalThis.__volume}`,
)
check('定时仍在走', mod.getSleepTimer().active === true)
advance(30)
check(
  '到点仍会暂停',
  globalThis.__calls.some((c) => c.fn === 'pause'),
)
check(
  '到点恢复的是用户调后的 0.5',
  Math.abs(globalThis.__volume - 0.5) < 1e-9,
  `实际 ${globalThis.__volume}`,
)

// 6) 取消：恢复音量 + 复位
reset()
mod.setSleepTimer(1)
advance(40) // 剩 20 秒，音量已被压
check('取消前音量已被压低', globalThis.__volume < 0.8)
mod.cancelSleepTimer()
check('取消后音量恢复', Math.abs(globalThis.__volume - 0.8) < 1e-9, `实际 ${globalThis.__volume}`)
check('取消后 active=false', mod.getSleepTimer().active === false)
check('取消后不再调用 pause', !globalThis.__calls.some((c) => c.fn === 'pause'))

// 7) 重新设定：先恢复被压低的音量
reset()
mod.setSleepTimer(1)
advance(40) // 剩 20 秒，已压低
const beforeReset = globalThis.__volume
mod.setSleepTimer(5)
check('重新设定前已压低', beforeReset < 0.8)
check(
  '重新设定后音量回到原值',
  Math.abs(globalThis.__volume - 0.8) < 1e-9,
  `实际 ${globalThis.__volume}`,
)
check(
  '重新设定后剩余为 300 秒',
  mod.getSleepTimer().remaining === 300,
  `实际 ${mod.getSleepTimer().remaining}`,
)

// 8) 非法输入被忽略
reset()
mod.setSleepTimer(0)
check('0 分钟被忽略', mod.getSleepTimer().active === false)
mod.setSleepTimer(-5)
check('负数被忽略', mod.getSleepTimer().active === false)
mod.setSleepTimer(Number.NaN)
check('NaN 被忽略', mod.getSleepTimer().active === false)
mod.setSleepTimer(Number.POSITIVE_INFINITY)
check('Infinity 被忽略', mod.getSleepTimer().active === false)

// 9) 预设档位与渐降时长
check('预设档位为 15/30/45/60/90', JSON.stringify(mod.SLEEP_TIMER_PRESETS) === '[15,30,45,60,90]')

// 10) 不写 localStorage（睡眠定时刻意只存内存）
// 只查**代码**里的调用，注释里提到 localStorage 不算——否则「为什么不落盘」的说明
// 本身就会让这条断言永远红。
const sleepSrc = await import('node:fs').then((fs) =>
  fs.readFileSync('src/hooks/useSleepTimer.ts', 'utf8'),
)
const sleepCode = sleepSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
check('源码不落 localStorage', !/localStorage\s*[.[]/.test(sleepCode))
check('源码不使用 sessionStorage', !/sessionStorage\s*[.[]/.test(sleepCode))

Date.now = realNow
globalThis.setInterval = realSetInterval
globalThis.clearInterval = realClearInterval

console.log(`\n${failed === 0 ? '✓' : '✗'} ${passed} 通过 / ${failed} 失败`)
process.exit(failed === 0 ? 0 : 1)
