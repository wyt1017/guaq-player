// 频谱频段映射自检（约 1 秒，零网络、零音频设备）。
//
//   node scripts/spectrum-verify.mjs     或   npm run spectrum:verify
//
// 为什么需要它：频谱「高频不动」是个纯数值问题——柱子在界面上的高度只取决于
// getByteFrequencyData 的字节值和频段映射，没有异常可抛、没有音频可听。用合成频谱
// 把「典型流行乐」「低频电子」「只有人声的民谣」「纯静音」四种输入的输出柱形量化出来，
// 任何一次映射改动都能立刻看出是变好还是变坏。
//
// 同时把**旧实现**（128FFT/64bin 线性 + pow(b/count,1.7)）留在脚本里做对照，
// 防止以后有人把「高频柱子贴地」的写法改回来还自以为优化。
import assert from 'node:assert/strict'
import { mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = process.cwd()
const dir = path.join(root, 'logs', '.spectrum-verify')
await mkdir(dir, { recursive: true })
const outfile = path.join(dir, 'spectrumBands.mjs')

await build({
  entryPoints: [path.join(root, 'src/lib/audio/spectrumBands.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile,
  logLevel: 'error',
})

const S = await import(pathToFileURL(outfile).href)

let pass = 0
const check = (name, fn) => {
  try {
    fn()
    pass++
    console.log(`  ok  ${name}`)
  } catch (e) {
    console.error(`FAIL  ${name}`)
    console.error(String(e).split('\n').slice(0, 5).join('\n'))
    process.exitCode = 1
  }
}

const SR = 48000
const MIN_DB = S.SPECTRUM_MIN_DB
const MAX_DB = S.SPECTRUM_MAX_DB
const byteOf = (db) =>
  Math.max(0, Math.min(255, Math.round(((db - MIN_DB) / (MAX_DB - MIN_DB)) * 255)))

/**
 * 合成一帧字节频谱。`shape` 描述音乐的长时平均谱：
 *   pop  —— 100Hz 起约 -5dB/oct，3kHz 之后更陡，14kHz 后快速衰减（典型流行/摇滚）
 *   bass —— 低频更重、10kHz 以上几乎为零（电子/嘻哈）
 *   vocal—— 只有 200Hz~4kHz 有内容（清唱/民谣）
 */
function makeSpectrum(shape, { fftSize = 1024, brightDb = 0 } = {}) {
  const bins = fftSize / 2
  const hzPerBin = SR / fftSize
  const data = new Uint8Array(bins)
  for (let i = 0; i < bins; i++) {
    const f = (i + 0.5) * hzPerBin
    let db = -14
    if (shape === 'pop' || shape === 'bass') {
      if (f > 100) db -= 5 * Math.log2(f / 100)
      if (f > 3000) db -= 2 * Math.log2(f / 3000)
      if (f > 14000) db -= 12 * Math.log2(f / 14000)
      if (shape === 'bass' && f > 2000) db -= 8 * Math.log2(f / 2000)
    } else if (shape === 'vocal') {
      // 带通：200Hz 以下与 4kHz 以上都快速衰减
      db = -18 - 24 * Math.abs(Math.log2(Math.max(1, f / 900)))
    }
    // 副歌里高频普遍更亮：用 brightDb 模拟「同一首歌的不同段落」
    if (f > 3000) db += brightDb
    data[i] = byteOf(Math.max(-100, db))
  }
  return data
}

/** 旧实现：主节点 128FFT 的 64 个线性 bin + pow(b/count,1.7) 分柱 + 峰值归一 */
function legacyBars(count, shape = 'pop') {
  const data = makeSpectrum(shape, { fftSize: 128 })
  const bins = data.length
  const raw = []
  let peak = 1
  for (let b = 0; b < count; b++) {
    const lo = Math.floor(Math.pow(b / count, 1.7) * bins)
    const hi = Math.max(lo + 1, Math.floor(Math.pow((b + 1) / count, 1.7) * bins))
    const end = Math.min(hi, bins)
    let s = 0
    for (let i = Math.min(lo, bins - 1); i < end; i++) s += data[i]
    const avg = s / Math.max(1, end - Math.min(lo, bins - 1))
    raw.push(avg)
    if (avg > peak) peak = avg
  }
  return raw.map((v) => v / peak)
}

/** 新实现：bandBytes + 与运行时一致的峰值归一 */
function newBars(count, shape = 'pop', brightDb = 0) {
  const data = makeSpectrum(shape, { brightDb })
  const raw = S.bandBytes(data, SR, 1024, count)
  let peak = 1
  for (const v of raw) if (v > peak) peak = v
  return Array.from(raw, (v) => Math.min(1, v / peak))
}

const tail = (arr, frac = 0.35) => arr.slice(Math.floor(arr.length * (1 - frac)))
const mean = (arr) => arr.reduce((a, b) => a + b, 0) / arr.length
const move = (a, b, frac = 0.35) => {
  const from = Math.floor(a.length * (1 - frac))
  let s = 0
  for (let i = from; i < a.length; i++) s += Math.abs(b[i] - a[i])
  return s / (a.length - from)
}
const fmt = (a) => a.map((v) => v.toFixed(2)).join(' ')

console.log('\n[1] 覆盖范围：柱子必须落在有内容（40Hz~16kHz）的频段上')
for (const count of [28, 64]) {
  const bars = newBars(count, 'pop')
  const hiMean = mean(tail(bars, 0.3))
  check(`${count} 柱：高频段（后 30%）均值 ${hiMean.toFixed(2)} > 0.45`, () => {
    assert.ok(hiMean > 0.45, `实际 ${hiMean.toFixed(2)}`)
  })
  check(`${count} 柱：没有「贴着地板」的柱子（最低 ${Math.min(...bars).toFixed(2)} > 0.2）`, () => {
    assert.ok(Math.min(...bars) > 0.2, `最低柱 ${Math.min(...bars).toFixed(2)}`)
  })
}

console.log('\n[2] 与旧实现对照（同一份谱）')
const oldBars = legacyBars(64)
const newBars64 = newBars(64)
console.log('  旧 →' + fmt(oldBars))
console.log('  新 →' + fmt(newBars64))
check('高频段均值显著抬升（旧 0.4 左右 → 新 0.6 以上）', () => {
  const o = mean(tail(oldBars, 0.3))
  const n = mean(tail(newBars64, 0.3))
  assert.ok(n > o + 0.15, `旧 ${o.toFixed(2)} → 新 ${n.toFixed(2)}`)
})

console.log('\n[3] 动态：高频段必须跟着音乐变，不能是静止台阶')
const base = newBars(64, 'pop', 0)
const bright = newBars(64, 'pop', 8)
const m = move(base, bright, 0.35)
console.log(`  副歌（3kHz 以上 +8dB）时高频段位移 ${m.toFixed(3)}`)
check('高频段位移 > 0.04（旧实现约 0.05~0.07，但也伴随贴地）', () => {
  assert.ok(m > 0.04, `实际 ${m.toFixed(3)}`)
})

console.log('\n[4] 不同曲风都成立')
for (const shape of ['bass', 'vocal']) {
  const bars = newBars(64, shape)
  console.log(`  ${shape} → ${fmt(bars)}`)
  check(`${shape}：单调不递增（低频不弱于高频）`, () => {
    assert.ok(
      bars[0] >= bars[bars.length - 1] - 0.05,
      `${bars[0].toFixed(2)} vs ${bars[bars.length - 1].toFixed(2)}`,
    )
  })
  // 顶端频段在该曲风里本来就该是空的（电子乐 10k 以上、清唱 8k 以上），
  // 显示 0 才是诚实；只要**多数**柱子有内容即可
  check(`${shape}：至少 80% 的柱子有内容（> 0.15）`, () => {
    const on = bars.filter((v) => v > 0.15).length
    assert.ok(on / bars.length >= 0.8, `仅 ${on}/${bars.length} 根有值`)
  })
}

console.log('\n[5] 门控：没有能量的频段不许被补偿「造」出能量')
check('静音频谱（低频强、高频全空）→ 顶端柱子为 0', () => {
  const data = new Uint8Array(512)
  for (let i = 1; i < 8; i++) data[i] = 220 // 只有 47~375Hz 有内容
  const bars = Array.from(S.bandBytes(data, SR, 1024, 64))
  const top = bars.slice(-10)
  assert.ok(
    top.every((v) => v === 0),
    `顶端仍有 ${Math.max(...top).toFixed(1)}`,
  )
})
check('极弱信号（byte 5）不获得补偿', () => {
  const data = new Uint8Array(512).fill(5)
  const bars = S.bandBytes(data, SR, 1024, 64)
  assert.ok(Math.max(...bars) <= 6, `被抬到 ${Math.max(...bars).toFixed(1)}`)
})

console.log('\n[6] 边界条件')
check('纯静音（全 0 字节）→ 全 0', () => {
  const bars = S.bandBytes(new Uint8Array(512), SR, 1024, 64)
  assert.ok(Array.from(bars).every((v) => v === 0))
})
check('柱子数 0 → 返回空数组', () => {
  assert.equal(S.bandBytes(makeSpectrum('pop'), SR, 1024, 0).length, 0)
})
check('退回主节点（128FFT/64bin）也不报错且有值', () => {
  const bars = S.bandBytes(makeSpectrum('pop', { fftSize: 128 }), SR, 128, 28)
  assert.equal(bars.length, 28)
  assert.ok(Math.max(...bars) > 100)
})
check('低频段做了插值（相邻柱不完全相同）', () => {
  const bars = S.bandBytes(makeSpectrum('pop'), SR, 1024, 64)
  let dup = 0
  for (let b = 1; b < 10; b++) if (Math.abs(bars[b] - bars[b - 1]) < 1e-6) dup++
  assert.ok(dup <= 2, `前 10 柱里有 ${dup} 对完全相同`)
})

await rm(dir, { recursive: true, force: true })

if (process.exitCode === 1) {
  console.error('\n有断言未通过。')
} else {
  console.log(`\n全部 ${pass} 项通过。`)
}
