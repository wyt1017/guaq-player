# AGENTS.md — GUAQ 桌面音乐播放器

> 面向 AI 编程代理的项目说明书。人类开发者请同步参考 `docs/` 下的设计/方案/记录文档。
> 本文件是**权威入口**：架构、命令、规范、禁区、调试方式都在这里集中说明。

项目代号 **GUAQ**（包名 `liquid-glass-player`），一个基于 Electron + React + Vite 的液态玻璃风格桌面音乐播放器。音乐数据来自网易云（`@meting/core` eapi 加密）及腾讯/酷狗补充曲库，取源走多级回退与完整性体检。

---

## 1. 项目架构与模块职责

整体分三层：**渲染层（React/Vite）** + **主进程（Electron）** + **音乐 API 服务端（纯 Node，可复用）**。

```
播放器/
├─ electron/                主进程 + preload（桌面壳）
│  ├─ main.ts               装配：app 生命周期 + 各功能模块 register*()
│  ├─ preload.ts            contextBridge 暴露 window.guaq（唯一主进程桥，白名单 API）
│  ├─ window.ts             主窗口创建 / 窗口控制 IPC（min/max/close）
│  ├─ tray.ts               系统托盘
│  ├─ lyricWindow.ts        桌面歌词浮窗 + 快捷键
│  ├─ musicHost.ts          音乐 API 宿主 IPC（music:request）+ 封面代理 IPC（media:fetch）
│  ├─ audioResolve.ts       取源编排：resolveAudio → 下载落地，返回本地文件路径
│  ├─ audioCache.ts         缓存目录/路径、完整性复检、下载落盘(.part→rename)、体积限额清理
│  ├─ mediaProtocol.ts      guaq-media 自定义协议（本地音频 Range 流 + 远端封面代理 + SSRF 防护）
│  ├─ log.ts                主进程日志 dlog（中文日志，[dbg]/[resolve]/[stream] 前缀）
│  └─ assets/               窗口/托盘图标（guaq.ico、icon.png）
├─ server/
│  └─ music.ts              音乐 API 实现（无框架，纯函数 handleMusicRequest），被主进程与 vite 中间件共用
├─ src/                     渲染层（React + 纯 CSS）
│  ├─ main.tsx              入口：createRoot 挂 <App/>
│  ├─ App.tsx               骨架：视图路由 + 全局 hook（取色/光影/快捷键/MediaSession）+ 桌面歌词桥
│  ├─ components/           UI 组件（NowPlaying/SearchPage/Sidebar/Lyric*/Scrubber/...）
│  ├─ hooks/
│  │  ├─ usePlayer.ts         播放核心（状态 + AnalyserNode 频谱），其余播放 hook 在 player/ 子目录
│  │  ├─ player/              transport.ts（musicJson 底层 transport）/ types.ts / 播放相关 hook
│  │  ├─ useCoverPalette.ts   封面取色 → 注入 --guaq-* CSS 变量
│  │  ├─ usePulse.ts          实时频谱能量 → --guaq-pulse
│  │  ├─ useFxSettings.ts     音效偏好（模块级 store + localStorage，命令式驱动 FxChain）
│  │  └─ useAppearance.ts     歌词主题 + 背景模式偏好
│  ├─ lib/
│  │  ├─ musicApi.ts          业务级 API：searchSongs/fetchToplists/fetchSongUrl（非桌面回退 /api/music 直链）
│  │  ├─ colorEngine.ts       封面取色引擎（离屏 canvas + 聚类 + @property 注册）
│  │  ├─ lyrics.ts / mediaUrl.ts / playStats.ts / a11y.ts
│  │  └─ audio/
│  │     ├─ fxChain.ts        音效链（EQ/重低音/混响/空间，可旁路 + 降级直通）
│  │     └─ fxPresets.ts      10 段频点表 + 预设参数（纯数据）
│  ├─ styles/               index.css（视觉系统骨架）、components.css
│  └─ vendor.d.ts / electron-env.d.ts
├─ scripts/                 构建/开发/诊断脚本（见第 3 节命令）
├─ public/                  字体（dm-sans/syne woff2）+ 静态资源
├─ vite.config.ts           dev server + 两个中间件：/api/music（音乐）、/api/audio（音频代理）
├─ tsconfig.json            **渲染层** TS 配置（strict，noUnusedLocals/Parameters）
├─ tsconfig.electron.json   **主进程 + server** TS 配置（含 electron/**, server/**）
├─ eslint.config.js         flat config：src 用 React 规则，electron/server/scripts 用 Node 环境
├─ .prettierrc.json         格式化（semi:false, singleQuote, printWidth:100）
├─ package.json             name=liquid-glass-player, type=module, main=dist-electron/main.js
├─ index.html               渲染层 HTML 入口（base 由 vite 设为相对路径，勿改）
├─ docs/                    设计/方案/记录（DESIGN.md、PLAN.md、修复方案.md、实施记录.md 等）
├─ tools/                   用户数据备份/恢复（备份恢复用户数据.bat）+ 诊断工具分发包（GUAQ播放诊断工具.zip）与 诊断播放.bat（双击启动器）
├─ .userdata-backup/        用户数据快照（听歌历史/收藏/歌单的 LevelDB），已 gitignore，个人数据绝不入库
└─ logs/                    dist-out.log 等构建日志
```

### 关键架构约定（务必遵守）

1. **音乐 API 单一代码路径**：`server/music.ts` 的 `handleMusicRequest(query)` 是**唯一**取源实现。
   主进程 `musicHost.ts` 直接 `import` 并包成 IPC；dev 下 vite 中间件 `/api/music` 也调用它。
   **不要在 vite 中间件里另写一份取源逻辑**，否则会出现「开发能播、打包不能播」。

2. **取源必须「先体检再落地」**：`audioResolve.ts` 取源 → `audioCache.ts` 落地前/后各做一次完整性
   体检（`isPreviewSize`，字节数/时长/码率比值）。直链约 1 小时失效，**桌面端绝不给 `<audio>` 裸直链**，
   永远走 `guaq-media://local?path=...` 的本地缓存文件；Web 预览无主进程时才回退 `/api/audio` 同源代理。

3. **窗口/音频隔离**：`createMediaElementSource` 对同一 `<audio>` 只能调一次（用 `WeakSet` 去重）；
   频谱在 `requestAnimationFrame` 里直接写 DOM，**不进 React 状态**，避免每帧 re-render。

4. **日志约定**：主进程中文日志，前缀标签 `[dbg]`/`[resolve]`/`[stream]`/`[cache]`；渲染层用 `console.debug('[dbg] …')`。
   Windows 下控制台需 `chcp 65001` 才不乱码（开发启动器已处理）。

5. **音效链位置固定**：信号方向必须是 `MediaElementSource → fxChain.input … fxChain.output → AnalyserNode → destination`。
   FxChain 只 `build()` 一次、节点跨歌曲复用（旋转相位与参数不被切歌打断），换歌只断 `output` 到旧 analyser 的连线。
   build 内部先接好 `inGate→outGate` 干声兜底再搭中间链路，**任何失败都降级为直通且必须有声音**；
   `isBuilt` 只表示能接线，判断「效果是否真的可用」要看 `healthy`（降级态为 false）。
   改动接线后必须跑 `npm run fx:verify`——接错线不会抛异常，只会「听起来没差别」。
   **空间旋转必须由 AudioParam 自动化（音频时钟）驱动，不能用 rAF / 定时器直接写位置**：
   窗口最小化或被遮挡时 Chromium 会暂停 rAF（Electron `backgroundThrottling` 默认开启），
   位置会冻在最后一帧，表现是「声音还在放但环绕卡住不动、切回窗口才继续」。
   现行实现按 300s 一段、50Hz 采样成 `setValueCurveAtTime` 曲线，定时器只负责提前补段；
   改速率/模式必须 `cancelAndHoldAtTime` 截断旧曲线再从当前相位续排（`cancelScheduledValues`
   对正在播放的曲线无效，会导致新曲线调度被拒、改了没反应）。

6. **每日推荐的策略层全在渲染层，服务端只允许「通用只读端点」**：
   曲库没有 genre 字段，曲风用两条信号——①「历史曲目 ∩ 各曲风榜」的命中率
   （`computeGenreAffinity`，榜单当分类器）；②网易云「相似歌曲」（`type=simi`，按 songId 查，
   返回同风格**其他歌手**，是「不要只推听过的歌手」的唯一正牌信号）。
   `simi` 是唯一为推荐新增的服务端端点，特征与 `url`/`lrc` 一致：只读、**必须校验 token**、
   不写任何推荐逻辑。除它之外不要在 `server/music.ts` 里加推荐相关代码。
   配额写死在 `recommend.DAILY_QUOTA`（熟悉 2 / 相似 10 / 曲风 4 / 探索 4），
   **单歌手全局限 2 首且统计曲目里所有歌手（含 feat）**——只算第一歌手会出现
   「合作曲里同一个人占三行」，用户视角仍是重复。榜单曲目走 `toplistCache` 两级 TTL
   （曲风榜 7 天、探索榜 1 天），生成结果按「当天日期 + salt」落缓存——**同一天不得重复召回**。
   「换一批」必须在**召回层换血**，不是只洗牌：种子从加权 top10 抽 5、熟悉歌手从 top6 抽 2
   （`weightedSample`，由独立的 `recallRand = day#salt#guaq-recall` 驱动），且生成新批前把
   上一批 20 首并入排除集（只排紧邻上一批，累计排除会把相似通道排空）。只改重排的话
   相似候选池恒为 ~15 首，用户看到的就是「换一批大多数相同」。
   并发去重必须**复用同一 Promise 并让两次调用一起 await**（`useDailyRecommend` 的 `inflight`）
   ——`src/main.tsx` 是 StrictMode，effect 双执行，「看到在飞就 return」会让第二次空转、
   第一次结果被序号守卫丢弃，表现为永远停在「正在生成」。

7. **`guaq.stats` 是用户资产：只许「剥冗余」，不许删记录**。
   用户明确要求过「不可以删用户听歌历史」——`playStats.ts` 里**不存在任何按日期或条数
   淘汰的逻辑**，加之前先确认这是不是用户要的。
   体积治理只走一条路：`days` 里每条不再重复存 name/artist/cover/duration（身份在 `total`
   里已有一份全集），展示时由 `hydrateDay()` 补齐。`compactDays()` 只剥字段，
   且 **`total` 里查不到的记录原样保留**（宁可多占几十字节也不冒丢身份的风险），
   `total` / `hours` 一字不动。
   三条最容易踩的回归（`npm run stats:verify` 全部覆盖）：
   ① 任何地方用 `e.key` 判断天记录是否有效都会让历史日期被判成「没听过」→ 连续天数静默归零
   （天记录的曲目主键是**对象键**，不是字段）；
   ② 展示层忘了 `hydrateDay` → 统计页今日榜首、日推的「最近听过」变空白行；
   ③ `setCovers` 又往每天灌一份 cover → 精简白做（24 条 × 180 天 ≈ 4300 份重复 URL）。

---

## 2. 入口文件速查

| 关注点 | 文件 |
|--------|------|
| 渲染层入口 | `src/main.tsx` |
| 应用骨架/视图路由 | `src/App.tsx` |
| 播放核心 hook | `src/hooks/usePlayer.ts` |
| API transport（底层） | `src/hooks/player/transport.ts` |
| 业务 API（搜索/取源/相似） | `src/lib/musicApi.ts`（含 `fetchSimilarSongs` → 服务端 `type=simi`） |
| 音乐 API 实现 | `server/music.ts` |
| 主进程装配 | `electron/main.ts` |
| 主进程↔渲染桥 | `electron/preload.ts`（`window.guaq`） |
| 取源落地 | `electron/audioResolve.ts` + `electron/audioCache.ts` |
| 自定义协议/代理 | `electron/mediaProtocol.ts` |
| 构建配置 | `vite.config.ts`、`scripts/build-electron.mjs` |
| 诊断入口 | `scripts/diagnose-playback.mjs`（开发）→ `diagnose-standalone.mjs`（核心） |
| 音效链引擎 | `src/lib/audio/fxChain.ts`（建图/setter/旁路/降级）+ `fxPresets.ts`（频点与预设数据） |
| 音效设置 store | `src/hooks/useFxSettings.ts`（模块级 + localStorage，setter 命令式驱动 FxChain） |
| 音效菜单 UI | `src/components/FxMenu.tsx`（入口在 `NowPlaying` 的 `.np-controls`，AppearanceMenu 右侧） |
| 音效链验证 | `scripts/fx-verify.mjs` → `npm run fx:verify` |
| 每日推荐 · 画像/重排（纯函数） | `src/lib/recommend.ts`（完播权重、曲风占比、同歌手打散、探索位、种子 PRNG） |
| 每日推荐 · 编排与当日缓存 | `src/lib/dailyRecommend.ts`（三通道召回 + 缓存 + salt 换一批） |
| 每日推荐 · 榜单缓存 | `src/lib/toplistCache.ts`（曲风榜 7 天 / 探索榜 1 天） |
| 每日推荐 · UI | `src/components/DailyPage.tsx` + `src/hooks/useDailyRecommend.ts` |
| 每日推荐 · 自检 | `scripts/daily-verify.mjs` → `npm run daily:verify` |
| 频谱频段映射 | `src/lib/audio/spectrumBands.ts`（对数 40Hz~16kHz + 粉噪补偿 + 静音门控，纯函数） |
| 频谱映射自检 | `scripts/spectrum-verify.mjs` → `npm run spectrum:verify` |
| 听歌统计存档 | `src/lib/playStats.ts`（`days` 只存 plays+seconds，曲目身份由 `total` 经 `hydrateDay()` 补齐） |
| 统计存档自检 | `scripts/stats-verify.mjs` → `npm run stats:verify` |

---

## 3. 常用命令

```bash
# 安装依赖（注意：esbuild / electron 的 postinstall 脚本已授权 allowScripts）
npm install

# 类型检查（两套 tsconfig：渲染层 + 主进程/server，必须都过）
npm run check            # tsc -b --noEmit && tsc -p tsconfig.electron.json --noEmit

# Lint（ESLint flat config，覆盖 src/electron/server/scripts）
npm run lint

# 格式化（Prettier，规则见 .prettierrc.json）
npm run format          # 写盘
npm run format:check    # 只检查

# 开发：仅渲染层（vite dev，含 /api/music、/api/audio 中间件），不含桌面壳
npm run dev

# 开发：完整桌面端（构建主进程 + 启动 Electron，自动处理 Windows 代码页/沙箱重试）
npm run dev:desktop
# 受限环境若仍秒退：GUAQ_NO_SANDBOX=1 npm run dev:desktop  直接 --no-sandbox

# 构建
npm run build           # build:renderer && build:electron
npm run build:renderer  # tsc -b && vite build → dist/
npm run build:electron  # tsc 类型检查 + esbuild 打包 electron/ + server/ → dist-electron/

# 打包成可分发包（electron-builder，输出 release/）
npm run dist            # 完整构建 + nsis 安装包
npm run dist:dir        # 免安装目录版

# 播放链路诊断（排查取源/试听/回退问题，约 1 分钟）
npm run diagnose                          # 默认 3 轮，测试「屋顶 周杰伦」
npm run diagnose -- --rounds 5            # 自定义轮数
npm run diagnose -- --song "晴天|周杰伦|269"   # 自定义测试歌

# 音效链离线验证（约 5 秒）：用本机 Chrome/Edge headless 的 OfflineAudioContext
# 渲染已知信号，量化 EQ 频响 / 重低音 / 混响尾音 / limiter 峰值 / 空间通路。
# 改动 fxChain 或 fxPresets 后必跑——Web Audio 接错线不会抛异常，只会「听起来没差」。
npm run fx:verify

# 频谱频段映射自检（约 1 秒，零网络、零音频设备）：用合成频谱量化「高频柱子有没有内容 /
# 会不会跟音乐变化 / 静音时会不会被补偿抬起来」。改动 spectrumBands 或 readSpectrumBars 后必跑。
npm run spectrum:verify

# 听歌统计存档自检（约 1 秒，零网络、零 DOM）：用合成旧格式存档验证精简逻辑——
# 「不删任何记录 / total 与 hours 一字不动 / 精简后展示仍能补齐曲名封面 /
# 连续天数不归零 / 重复调用不重复写盘」。改动 playStats 的结构或 compactDays 后必跑。
npm run stats:verify

# 每日推荐纯函数自检（约 2 秒，零网络）：用合成数据量化「完播判定 / 曲风占比 /
# 同歌手打散 / 探索位落点 / 同日可复现」。改动 recommend.ts 后必跑——
# 这类问题不会抛异常，只会让推荐「看起来变差」。
npm run daily:verify
```

> 各命令的 npm script 定义在 `package.json`，改动脚本语义前先读对应 `scripts/*.mjs`。

---

## 4. 代码规范与目录约定

- **语言/格式**：TypeScript（strict）。Prettier 规则：`semi:false`、`singleQuote:true`、
  `printWidth:100`、`trailingComma:all`、`tabWidth:2`、`arrowParens:always`、`endOfLine:auto`。
  提交前跑 `npm run format`。
- **Lint 红线**：`noUnusedLocals`/`noUnusedParameters` 为 error；未用变量用 `_` 前缀忽略
  （ESLint 已配 `argsIgnorePattern:'^_'`）。React 环境 `react-hooks/rules-of-hooks` 必须遵循。
- **样式**：纯 CSS（**不用 Tailwind**），视觉令牌集中在 `src/styles/index.css`（用 `--guaq-*` CSS 变量驱动光影）。
  新增颜色/动画走 CSS 变量，不要写死十六进制散落在组件。
- **目录边界**：
  - 渲染层只放 `src/`，主进程只放 `electron/`，音乐 API 只放 `server/`，三者通过 `server/music.ts` 复用。
  - 改动主进程 API 时，渲染层通过 `window.guaq`（见 `electron/preload.ts`）调用，**不要**把 `ipcRenderer` 直接暴露出去。
  - UI 组件放 `src/components/`，可复用业务 hook 放 `src/hooks/`，纯函数工具放 `src/lib/`。
- **注释文化**：本项目代码注释极详尽（含「为什么这样写」与历史坑）。新增/修改关键逻辑时，
  用中文写清动机与边界条件，与既有风格保持一致。
- **命名**：组件 PascalCase，hook `useXxx`，文件与目录 kebab-case 或小写。

---

## 5. 禁区（不要动的东西）

> 这些改动极易造成「开发能跑、打包崩」或破坏安全模型，除非明确需求，不要碰。

1. **不要改 `electron/preload.ts` 的暴露面**：`contextBridge.exposeInMainWorld('guaq', …)` 是唯一的
   主进程桥，且**只暴露白名单方法**，绝不能把 `ipcRenderer` 整体交出去（会破坏渲染层隔离）。
   新增渲染层可调能力，只能在 `api` 对象里加一个被主进程 IPC 处理的方法。

2. **不要改 `server/music.ts` 的安全/令牌约定**：`MUSIC_TOKEN='guaq-player-2026'`、`url`/`lrc`
   接口须带 token 校验、回退源清单与取源体检逻辑（`isPreviewSize`）——这些是保证「不滥用 + 不误判试听片段」的核心。
   调取源策略前先读 `server/music.ts` 顶部与 `isPreviewSize` 注释（「宁可漏判，绝不误判」原则）。

3. **不要削弱 `mediaProtocol.ts` / `vite.config.ts` 的 SSRF 防护**：封面代理只放行公网 `http(s)`、
   封死 `file://` 与内网/云元数据地址（`isPrivateHost`）。改动代理目标校验前先理解 IPv4-mapped IPv6
   （`::ffff:169.254.169.254`）这类绕过手法。

4. **不要改构建产物路径与 `vite.config.ts` 的 `base:'./'`**：相对 base 是 Electron 用 `loadFile`
   （file://）加载时资源能解析的前提，改绝对路径会黑屏。主进程产物必须是 `dist-electron/main.js`
   （包 `main` 字段指向它），且 `preload` 输出为 `.cjs`。

5. **不要动 `tsconfig*.json` 的 strict / noUnused* 开关**：它们是有意设严的，用来拦截「开发能跑、打包崩」的隐患。

6. **不要做迁移类大改**：本项目已稳定运行（v0.6.5）。在没有明确需求时，不要：
   - 把音乐 API 从 `server/music.ts` 搬到 vite 中间件或外部服务；
   - 把纯 CSS 换成 Tailwind / UI 框架；
   - 把 React 状态迁移到外部 store（当前播放状态在 hook 内，频谱刻意绕开 React）；
   - 改 `@meting/core` 的网易云 eapi 加密适配（`patchNetease` 里的 aes-js 替换是有意规避 Node 版本差异）。

7. **不要生成会覆盖既有手写逻辑的代码**：诊断/构建脚本是定制逻辑（`scripts/diagnose-standalone.mjs`、
   `build-electron.mjs`、`dev-desktop.mjs`），不要整体重写。需要新脚本时新建文件，并在 `package.json` 注册。

8. **不要改动 `electron/main.ts` 的启动顺序**：`setPath('userData')` 必须在 `requestSingleInstanceLock()`
   之前、`app.whenReady()` 之前（见文件内注释，否则单实例锁落到错误目录导致启动即退出）。

9. **不要碰生成的产物目录**：`dist/`、`dist-electron/`、`release/`、`node_modules/`、`.electron-data/`、
   `build/` 都在 `.gitignore` 里，由构建生成，不要手动编辑或提交。

10. **公共 API 边界**：渲染层对主进程的契约是 `window.guaq`（类型见 `electron/preload.ts` 的 `GuaqApi`）。
    改 `api` 的方法签名会同时破坏渲染层调用方与 preload，属于公共 API 变更，需同步更新双方并说明。

---

## 6. 常见坑与调试方式

### 6.1 取源：很多歌显示「试听片段」/ 只有十几秒
- 根因：上游在受限曲目上只给试听片段。`server/music.ts` 已用「字节数÷期望字节数（按**实际码率**算）」做体检，
  并多级回退（eapi → gdstudio → injahow → 网易云同名重搜）。
- 排查：`npm run diagnose` 看每首歌的 `via`/rejected 分布；或渲染层控制台 `[dbg] resolveAudio 返回 …`。
- 注意：`isPreviewSize` 故意「宁漏不误」——时长/码率未知时一律放行，避免把低码率完整曲误杀。

### 6.2 桌面端启动即退 / 黑屏
- 启动秒退且退出码 `0x80000003`（STATUS_BREAKPOINT）：Chromium 沙箱在受限环境起不来。
  `npm run dev:desktop` 已内置自动 `--no-sandbox` 重试；仍不行就 `GUAQ_NO_SANDBOX=1 npm run dev:desktop`。
- 黑屏：先确认 `vite.config.ts` 的 `base` 是 `./`（相对路径）；再清 `dist/`+`dist-electron/` 重新 `npm run build`。

### 6.3 缓存目录写到了系统盘而非项目内
- 现象：dev 期缓存污染正式版。原因：`getAudioCacheDir()` 必须**惰性求值**（函数，非模块常量），
  因为 `app.setPath('userData')` 写在 `main.ts` 的 import 之后。不要在 `audioCache.ts` 里把目录固化成顶层常量。

### 6.4 封面临摹取色抛 SecurityError / 频谱归零
- 跨源图片污染 canvas：桌面端封面必须经 `guaq.mediaUrl()`（preload 包成 `guaq-media://proxy`，带 CORS 头）；
  Web 预览走 `/api/audio` 同源代理。`src/lib/mediaUrl.ts` 的 `coverUrl()` 已按环境分流，不要改成直连。

### 6.5 音频进度条拖不动 / 本地缓存 403
- `<audio>` 拖拽依赖 Range 支持。`guaq-media://local` 已实现 Range 流式（`mediaProtocol.ts` 的 `parseRange`）。
- 403 通常是路径穿越被拦或不在缓存目录内；确保桌面端走 `audioResolve` 落地后的本地路径，不要手拼 url。

### 6.6 中文日志乱码
- Windows 控制台默认 GBK。开发启动器 `scripts/dev-desktop.mjs` 已 `chcp 65001`；分发版 `诊断播放.bat` 也带 `chcp 65001`。
  自己起进程调试时记得切代码页。

### 6.7 诊断工具分发
- `tools/诊断播放.bat` 是双击启动器，已指向 `..\scripts\diagnose-playback.mjs`；`tools/GUAQ播放诊断工具.zip`
  是历史分发包（含独立 bat 副本），仅作归档，**不参与开发**，不要依赖它里面的逻辑。
- 修改诊断逻辑只改 `scripts/diagnose-standalone.mjs`（开发与 zip 共用同一份源码，避免漂移）。

### 6.7.1 用户数据备份 / 恢复（`tools/备份恢复用户数据.bat`）
- 改代码前先跑它选「1」备份，改完选「2」导入。备份落在 `.userdata-backup/<YYYYMMDD-HHMMSS>/`，
  已在 `.gitignore`（个人数据绝不入库）。
- **两级数据源必须都覆盖**：打包版 `%APPDATA%\GUAQ`，开发版 `<项目>\.electron-data`。
  注意开发版的 localStorage 不在 `.electron-data\Local Storage`，而在 **`.electron-data\session\Local Storage`**
  ——`main.ts` 把 `sessionData` 单独指到了 `.electron-data/session`。脚本按整目录镜像 + 同层级写回，不区分。
- **只备份不可重生成的**：`/XD` 排除 `audio-cache`、`Cache`、`Code Cache`、`GPUCache`、`Dawn*`、
  `ShaderCache`、`blob_storage`、`logs`。打包版实测 571MB 里 523MB 是 `Cache`，不排除会让备份失去可用性。
- **恢复不删任何东西**：把将被覆盖的 `Local Storage` / `Session Storage` / `Preferences` /
  `Local State` / `Network` 改名成 `*.before-restore-<时间戳>` 后再覆盖；`robocopy /E` 只覆盖不删除。
  这样做而不是 `/MIR`，是为了让 leveldb 目录保持「干净还原」同时留退路。
- 脚本里有三条必须守住的实现约束（都踩过）：
  1. **文件存 GBK + `chcp 936`**。UTF-8 + `chcp 65001` 时 cmd 会在 `rem`/`echo` 行上按字节切断中文，
     表现为中文注释后半截被当命令执行（`'开备份目录' is not recognized`）。
  2. **`find.exe` / `tasklist.exe` 写 `%SystemRoot%\System32\` 绝对路径**。裸 `find` 会被 Git Bash 的
     POSIX find 劫持，进程检测静默失效 → 应用开着也照备份/照恢复。
  3. **`echo` 里的 `<` `>` 必须转义成 `^<` `^>`**，否则被当成重定向（`echo <名称>…` 直接报错中断恢复）。
  4. 备份列表**不要用 `for /f in ('dir …')`**（子 cmd 会抢 stdin，把用户的编号输入吃掉），
     改为 `dir > 临时文件` + `for /f "usebackq"`；排序用 `/o-d`（按时间）而非 `/o-n`（按名称，
     中文命名的旧备份会挤到最新位置）。

### 6.8 单实例 / 多窗口竞态
- `electron/main.ts` 在 `whenReady` 前判定单实例锁，且排在 `setPath('userData')` 之后（锁依赖 userData 目录）。
  改动启动顺序前先读 `main.ts` 注释。

### 调试入口速查
- 渲染层：`npm run dev` 后浏览器开 `http://localhost:5180`，DevTools 看 `[dbg]` 日志。
- 桌面端：`npm run dev:desktop`，主进程日志在启动终端（[dbg]/[resolve]/[stream]）。
- 播放链路：先 `npm run diagnose`，按 `via`/reason 定位是上游、回退还是体检问题。
- 音效链：`npm run fx:verify` 出量化结论（EQ 频响/尾音/峰值）；「开了音效没变化」先看它，
  再确认 `FxMenu` 里是不是显示了「音效还没接入音频图」（说明音频图没建成，多在 Web 预览下）。
- 类型/Lint 卡点：`npm run check` + `npm run lint` 是 CI 级门槛，提交前必过。
