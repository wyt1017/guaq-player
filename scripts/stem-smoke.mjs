// P0 冒烟测试：onnxruntime-node 能否在本机 / Electron 33 下加载并跑通 MDX 推理。
//
// 为什么先做这一步（方案 §2.3 P0 步 1）：
//   `onnxruntime-node` 带原生 .node 与 DLL，能否在 Electron 33（Node 20 ABI）里加载、
//   DirectML EP 是否可用，是整个 MDX 路线的前置条件。这一步不过就要转 Demucs.cpp，
//   此时若已经搬完 500 行 DSP，全白做。成本半小时，收益是把最贵的风险前移。
//
// 用法：
//   npm i --no-save onnxruntime-node          # 先装（P0 通过前不进 package.json）
//   node scripts/stem-smoke.mjs               # 自动找 .electron-data/stem-models/*.onnx
//   node scripts/stem-smoke.mjs --model <path>
//   node scripts/stem-smoke.mjs --download    # 没有模型时自动下 Inst_HQ_3（67MB）
//
// 输出三件事：
//   1. onnxruntime-node 版本与可用 EP
//   2. DirectML 能否建会话（能则说明有 GPU 加速，方案里 2–8 分钟的估算要重估）
//   3. 单块推理耗时 → 折算成一首 4 分钟歌的总耗时
//
// 注意：这里只验「能不能跑、多快」，不验音质。音质由 P0 步 2（对拍频谱图）负责。

import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

// 与方案 §9.1 保持一致：默认模型是主轨为 Instrumental 的 Inst_HQ_3。
const DEFAULT_MODEL = {
  name: 'UVR-MDX-NET-Inst_HQ_3',
  url: 'https://huggingface.co/Blane187/all_public_uvr_models/resolve/main/UVR-MDX-NET-Inst_HQ_3.onnx',
  sha256: '317554b07fe1ea5279a77f2b1520a41ea4b93432560c4ffd08792c30fddf9adc',
  bytes: 66759214,
  // 来自 web-audio-separation 的 registry.ts（UVR model_data_new.json 口径）
  dimF: 3072,
  dimT: 256, // = 2 ** mdx_dim_t_set(8)
  nFft: 6144,
  hop: 1024,
  overlap: 0.25,
}

const args = process.argv.slice(2)
const argOf = (name) => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : undefined
}
const wantDownload = args.includes('--download')

const log = (...a) => console.log(...a)
const rule = (t) => log(`\n${'─'.repeat(64)}\n${t}\n${'─'.repeat(64)}`)

/** 找模型：命令行 > 环境变量 > dev 的 .electron-data > 正式 userData */
function findModel() {
  const explicit = argOf('--model') ?? process.env.GUAQ_STEM_MODEL
  if (explicit) return explicit
  const candidates = [
    join(root, '.electron-data/stem-models'),
    join(process.env.APPDATA ?? '', 'GUAQ/stem-models'),
    join(root, 'stem-models'),
  ]
  for (const dir of candidates) {
    for (const name of [DEFAULT_MODEL.name, 'Kim_Vocal_2', 'UVR_MDXNET_KARA_2']) {
      const p = join(dir, `${name}.onnx`)
      if (existsSync(p)) return p
    }
  }
  return null
}

async function sha256(file) {
  const buf = await readFile(file)
  return createHash('sha256').update(buf).digest('hex')
}

async function download() {
  const dir = join(root, '.electron-data/stem-models')
  const file = join(dir, `${DEFAULT_MODEL.name}.onnx`)
  if (existsSync(file)) {
    log(`模型已存在：${file}`)
    return file
  }
  await mkdir(dir, { recursive: true })
  log(`下载 ${DEFAULT_MODEL.name}（约 ${(DEFAULT_MODEL.bytes / 1048576).toFixed(0)}MB）…`)
  const t0 = Date.now()
  const resp = await fetch(DEFAULT_MODEL.url)
  if (!resp.ok) throw new Error(`下载失败 HTTP ${resp.status}`)
  const buf = new Uint8Array(await resp.arrayBuffer())
  const got = createHash('sha256').update(buf).digest('hex')
  if (got !== DEFAULT_MODEL.sha256) {
    throw new Error(`SHA256 不符：期望 ${DEFAULT_MODEL.sha256}，实际 ${got}`)
  }
  await writeFile(file, buf)
  log(`下载完成 ${(buf.byteLength / 1048576).toFixed(1)}MB，耗时 ${Date.now() - t0}ms，SHA256 校验通过`)
  return file
}

// ── 1. 环境 ────────────────────────────────────────────────────────
rule('1 / 4  环境')
log(`Node          ${process.versions.node}`)
log(`Electron      ${process.versions.electron ?? '(未运行在 Electron 内)'}`)
log(`平台/架构      ${process.platform}-${process.arch}`)
log(`CPU 逻辑核数   ${(await import('node:os')).cpus().length}`)
if (!process.versions.electron) {
  log('提示：本脚本跑在纯 Node。N-API 是 ABI 稳定的，结论可参考；')
  log('      但 Electron 主进程的 V8/Node 版本不同，正式结论仍需在 dev:desktop 里复核一次。')
}

// ── 2. 加载 onnxruntime-node ───────────────────────────────────────
rule('2 / 4  加载 onnxruntime-node')
let ort
try {
  ort = await import('onnxruntime-node')
  log(`版本          ${ort.env?.versions?.common ?? '未知'}`)
  log('状态          可加载 ✅')
} catch (e) {
  // 区分「没装」与「装了但加载失败」：前者不是结论，只是还没开始验。
  // 混为一谈会让人误以为已经证明了路线不可行。
  if (e?.code === 'ERR_MODULE_NOT_FOUND') {
    log('状态          未安装 ⚠️')
    log('\n先安装（P0 通过前不要写进 package.json）：')
    log('  npm i --no-save onnxruntime-node')
    log('  npm run stem:smoke -- --download      # 顺便下模型（67MB）')
    process.exit(2)
  }
  log(`状态          加载失败 ❌\n${String(e)}`)
  log('\n结论：onnxruntime-node 装了但加载不了（原生模块/ABI/DLL 问题）。')
  log('按方案 §2.3 转 Demucs.cpp，不要继续移植 DSP。')
  process.exit(1)
}

// ── 3. 模型 ────────────────────────────────────────────────────────
rule('3 / 4  模型')
let modelPath = findModel()
if (!modelPath && wantDownload) modelPath = await download()
if (!modelPath) {
  log('未找到模型。两种做法：')
  log(`  node scripts/stem-smoke.mjs --download          自动下载 ${DEFAULT_MODEL.name}`)
  log('  node scripts/stem-smoke.mjs --model <path.onnx>  用已有模型')
  log('\n（跳过推理测试，仅确认了 ORT 可加载。）')
  process.exit(0)
}
const st = await stat(modelPath)
log(`路径          ${modelPath}`)
log(`大小          ${(st.size / 1048576).toFixed(1)}MB`)
if (st.size === DEFAULT_MODEL.bytes) {
  const got = await sha256(modelPath)
  log(`SHA256        ${got === DEFAULT_MODEL.sha256 ? '一致 ✅' : '不一致 ⚠️ ' + got}`)
}

// ── 4. 建会话 + 单块推理 ──────────────────────────────────────────
rule('4 / 4  建会话与单块推理')

/**
 * 依次尝试 EP 列表，返回第一个建成功的会话。
 *
 * 不直接传 ['dml','cpu']：若 DML 建失败，我们要能区分「DML 不可用」和「模型本身有问题」，
 * 所以先单独试 dml、再单独试 cpu，而不是让 ORT 自己静默回落。
 *
 * **DirectML 必须关掉 mem pattern 与并行执行**（ORT 官方文档明确要求，否则直接返回错误）：
 *   - `enableMemPattern: false`
 *   - `executionMode: 'sequential'`
 * 漏了这两项会得到一个假的「DML 不可用」结论 —— 白白放弃 GPU 加速。
 * 另外 DML 只在**形状固定**时才能充分优化，我们的输入是固定的 [1,4,dimF,dimT]，符合。
 */
async function trySession(ep, threads) {
  const isDml = ep === 'dml'
  const opts = {
    executionProviders: [ep],
    graphOptimizationLevel: 'all',
    ...(isDml
      ? { enableMemPattern: false, executionMode: 'sequential' }
      : { intraOpNumThreads: threads }),
  }
  const t0 = Date.now()
  const session = await ort.InferenceSession.create(modelPath, opts)
  return { session, ms: Date.now() - t0 }
}

const cpuCount = (await import('node:os')).cpus().length
const threads = Math.max(1, cpuCount - 2)

let session = null
let activeEp = null
// Windows 才试 DML；macOS/Linux 上会直接失败，没必要浪费一次建会话的时间
const epCandidates = process.platform === 'win32' ? ['dml', 'cpu'] : ['cpu']
for (const ep of epCandidates) {
  try {
    const r = await trySession(ep, threads)
    session = r.session
    activeEp = ep
    log(`EP ${ep.padEnd(4)}     建会话成功，耗时 ${r.ms}ms ✅`)
    break
  } catch (e) {
    log(`EP ${ep.padEnd(4)}     建会话失败：${String(e).split('\n')[0]}`)
  }
}
if (!session) {
  log('\n结论：模型无法建会话。检查模型是否完整（SHA256）、ORT 版本与算子兼容性。')
  process.exit(1)
}
log(`实际使用 EP   ${activeEp}${activeEp === 'cpu' ? '（无 GPU 加速，耗时按 CPU 估）' : '（GPU 加速可用 ✅）'}`)

// 用模型自己声明的输入维度，缺失/动态维再回落 profile 值
const meta = session.inputMetadata?.[0]
const dims = Array.isArray(meta?.dimensions) ? meta.dimensions : []
const dimF = dims[2] > 0 ? dims[2] : DEFAULT_MODEL.dimF
const dimT = dims[3] > 0 ? dims[3] : DEFAULT_MODEL.dimT
log(`输入声明      [${dims.join(', ') || '未知'}]  → 实际按 [1,4,${dimF},${dimT}] 构造`)

const input = new Float32Array(4 * dimF * dimT)
const tensor = new ort.Tensor('float32', input, [1, 4, dimF, dimT])
const inputName = meta?.name ?? 'input'

// 预热一次（首次 run 含算子编译/内存分配，不计入稳态耗时）
await session.run({ [inputName]: tensor }).catch((e) => {
  log(`首次 run 失败：${String(e).split('\n')[0]}`)
  process.exit(1)
})

const ROUNDS = 3
const times = []
for (let i = 0; i < ROUNDS; i++) {
  const t0 = performance.now()
  await session.run({ [inputName]: tensor })
  times.push(performance.now() - t0)
}
times.sort((a, b) => a - b)
const blockMs = times[Math.floor(times.length / 2)]
log(`单块推理      中位 ${blockMs.toFixed(0)}ms（${times.map((t) => t.toFixed(0)).join(' / ')} ms）`)

// 折算整首：帧数 = 时长 × 采样率 / hop；块数 = 帧数 / (dimT × (1 - overlap))
const framesOf = (sec) => (sec * 44100) / DEFAULT_MODEL.hop
const hopFrames = Math.round(dimT * (1 - DEFAULT_MODEL.overlap))
const blocksOf = (sec) => Math.ceil(framesOf(sec) / hopFrames)

log('\n折算总耗时（只算推理，不含解码/STFT/编码，实际会再高 20–40%）：')
for (const min of [3, 4, 5]) {
  const n = blocksOf(min * 60)
  log(`  ${min} 分钟的歌：${String(n).padStart(3)} 块 × ${blockMs.toFixed(0)}ms ≈ ${((n * blockMs) / 1000 / 60).toFixed(1)} 分钟`)
}

rule('结论')
log(`ORT 可加载      ✅  ${ort.env?.versions?.common ?? ''}`)
log(`EP              ${activeEp}`)
log(`单块推理        ${blockMs.toFixed(0)}ms`)
log('')
const total4 = (blocksOf(240) * blockMs) / 1000
if (activeEp === 'dml') {
  log(`→ GPU 可用。4 分钟歌约 ${total4.toFixed(0)} 秒（仅推理，实际再高 20–40%）。`)
  log('  这个量级才谈得上「可用」，方案 §11 的「2–8 分钟」可以作废。')
} else {
  log(`→ 只有 CPU。4 分钟歌约 ${(total4 / 60).toFixed(1)} 分钟（仅推理）。`)
  log('  三个可试的加速方向，按收益排序：')
  log('   1. 换 DirectML：确认显卡是否 DX12（GTX600/RX7000/HD4600 以上即可），')
  log('      并检查 session 选项是否漏了 enableMemPattern:false / executionMode:sequential')
  log('   2. 换更轻的模型：UVR_MDXNET_KARA_2（n_fft 5120 / dim_f 2048，约少 45% 算力，模型仅 30MB）')
  log('   3. int8 动态量化：CPU 上通常再快 1.5–2.5×，质量需对拍验证')
}
log('')
log('下一步（P0 步 2）：移植 web-audio-separation 的 mdx_separator.ts + pffft_stft.ts')
log('+ stem_math.ts 到 scripts/stem-proto.mjs，用同一模型跑一首真实歌曲，')
log('与它 tests/reference/spectrograms/from_python/ 下的参考频谱图对拍。')
log('对拍时主轨与「相减出来的另一轨」都要比 —— 只比主轨看不出 compensate 放错位置。')
