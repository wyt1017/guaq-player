# AGENTS.md — GUAQ 桌面音乐播放器

> 面向 AI 编程代理的项目说明书。人类开发者请先读 `README.md`，再按需查阅 `docs/` 下的设计/方案/记录文档。
> 本文件是**权威入口**：架构、命令、规范、禁区、调试方式都在这里集中说明。

项目代号 **GUAQ**（包名 `liquid-glass-player`），当前版本 **1.14.0**。一个基于 Electron + React + Vite 的液态玻璃风格桌面音乐播放器。音乐数据来自网易云（`@meting/core` eapi 加密）及腾讯 / 酷狗补充曲库，并以酷我跨源兜底（B 站源因翻唱 / 现场误命中已禁用，实现保留未启用）；取源走多级回退与完整性体检。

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
│  ├─ cloudAuth.ts / cloudClient.ts / cloudHost.ts / cloudSync.ts
│  │                        账号登录门禁、会话加密、云端统计/收藏/歌单同步
│  ├─ background.ts         自定义背景图导入与落盘
│  ├─ miniTaskbar.ts        Windows 任务栏播控服务：窗口构造/停靠轮询/吸附/hover/呈现淡入淡出
│  ├─ miniGeometry.ts       播控纯函数判定层（档位/停靠矩形/稳定化/吸附/缓动，零 Electron/DOM/IO）
│  ├─ miniWidgetHtml.ts     播控小窗与吸附预览窗的内联 HTML（data: URL 加载）
│  ├─ musicHost.ts          音乐 API 宿主 IPC（music:request）+ 封面代理 IPC（media:fetch）
│  ├─ audioResolve.ts       取源编排：resolveAudio → 下载落地，返回本地文件路径；高品质后台就绪发 audio:hq-ready
│  ├─ audioCache.ts         缓存目录/路径、完整性复检、下载落盘(.part→rename)、体积限额清理
│  ├─ mediaProtocol.ts      guaq-media 自定义协议（本地音频 Range 流 + 远端封面代理 + SSRF 防护）
│  ├─ log.ts                主进程日志 dlog（中文日志，[dbg]/[resolve]/[stream] 前缀）
│  ├─ updater.ts / version.ts  版本清单检查（静态站点 version.json，失败静默）+ 纯函数校验（数字段比较 / https 白名单）
│  └─ assets/               窗口/托盘图标（guaq.ico、icon.png）
├─ server/
│  ├─ music.ts              音乐 API 实现（无框架，纯函数 handleMusicRequest），被主进程与 vite 中间件共用
│  ├─ kugou.ts              酷狗网关（android 签名 + 风格日推），只读、由 music.ts 的 type=kgStyle 调用
│  ├─ textMatch.ts          「同名异版」甄别共用口径（归一化/歌手集合/伴奏标记），酷我与同名重搜共用
│  └─ sources/              跨源兜底注册表：types.ts（契约）/ registry.ts（并发竞速）/ kuwo.ts（酷我，现役）/ bilibili.ts（B 站，已禁用、文件保留）
├─ src/                     渲染层（React + 纯 CSS）
│  ├─ main.tsx              入口：createRoot 挂 <App/>
│  ├─ App.tsx               骨架：视图路由 + 全局 hook（取色/光影/快捷键/MediaSession）+ 桌面歌词桥
│  ├─ components/           UI 组件（NowPlaying/SearchPage/Sidebar/LikesPage/RankingPage/DailyPage/StatsPage/...）
│  ├─ hooks/
│  │  ├─ usePlayer.ts         播放壳层（状态 + AnalyserNode 频谱），其余播放逻辑在 player/ 子目录
│  │  ├─ player/              engine.ts（双 deck）/ state.ts / queueStore.ts / queueOrder.ts / transport.ts / types.ts
│  │  ├─ useAccount.ts / useCloudSync.ts  登录态与云同步状态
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
├─ README.md                人类入口：功能清单、快速开始、命令与文档地图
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
   **空间四个模式必须各占一个「维度」，不许只是同一条曲线调参数**（用户反馈过「3D 旋转和环绕没区别」，
   当时两者横向位移相关系数 0.999：同周期、同一条正弦）。现行分工写在 `src/lib/audio/spatial.ts`：
   旋转 = HRTF 单源绕**倾斜轨道**（`positionY` 有 ±0.5 的俯仰，前后靠高度差分开）；
   环绕 = **不走 panner**，改由「M/S 展宽（宽 1.5× + 响度补偿）+ StereoPanner 慢摆」承担，
   因为单源 HRTF 无论怎么调都只是「左右晃」，包围感只能来自宽度这个维度。
   两条硬约束：① `ChannelSplitter` 收到单声道输入**不会**上行混音（实测输出口 1 恒静音，
   重构后只剩左声道、响度直掉 6dB），所以 `wIn` 必须显式 `channelCount=2 & explicit`；
   ② 展宽必须带 `widenTrim` 补偿，否则「一开环绕就变响」。这两条由 `npm run fx:verify`
   的「轨迹契约」段把守（俯仰幅度、环绕 y≡0、端点停顿占比、展宽补偿）。
   **切歌淡入淡出走 `fxChain.fadeOut/fadeIn`（调的是 `outGate` 总增益），但淡出不能紧跟 `disposeAudio()`**：
   `pause()` 是同步生效的，元素一停，斜坡就没有声源可作用，听感仍是硬切（曾经就这么「实现」过一版）。
   现行做法见 `engine.ts` 的 `fadeOutAndRelease`：立刻摘 `audio` 引用（防事件误判）、延迟 200ms 再停声，
   且延时回调必须判 `audio === a` —— deck 池只有两个元素，旧 deck 可能已被下一首复用，停了就把新歌掐断。
   `outGate` 是**所有 deck 共用**的出口增益，所以新歌起播前要先 `stopFadingDeck()`，
   否则 `fadeIn` 会把还在淡出的旧歌一起抬回满音量。这条由 `npm run fx:verify` 的淡入/淡出包络用例把守。

   **「同一时刻只有一首歌出声」是硬不变量，由 `silenceOtherDecks()` 在所有起播点兑现**
   （`startPlayback` / `play()` / `loop` 重播）。为什么必须有它：双 deck 池最危险的失效不是抛错，
   而是**漏停**——旧元素还在播，却已经不在 `audio` 上，任何「只停当前 audio」的代码都命中不到它，
   用户按暂停/切歌也无效，听感就是「几首歌一起放」。逐分支读代码看不出这类问题（每支都对），
   所以用不变量兜底：起播前遍历池子，非本次 deck、非淡出中的元素只要还在响就硬停，并打
   `[dbg] 检测到非活跃 deck 仍在出声` 日志。新增起播路径时**必须**同样走 `silenceOtherDecks`。

   **淡出延迟停声的判据是「这个元素是否真接在图上」（`isElementWired`），不能只看 `fxChain.isBuilt`**：
   首次播放时 AudioContext 可能还是 suspended，`ensureAudioGraph` 会提前返回、元素保持**原生输出**；
   之后 `isBuilt` 已为 true 但该元素从未接线，`fxChain.fadeOut` 对它完全无效 —— 延迟 200ms 只会让它
   **满音量**和新歌叠在一起（我实测到的「有时两首歌并行」就是这个）。未接线一律立即 `hardStopDeck`。

   **开发期热更新必须收尾**：媒体元素播放期间不会被 GC，Vite 替换 `engine.ts` 后旧 `decks`/`audio`
   随模块消失，新实例是空池子 —— 那几首歌会一直响，且**按暂停/切歌都命中不到它们**（网页端最明显）。
   现在有三层，缺一不可：① **跨代登记**——`createDeck` 把元素塞进 `window.__guaqAudioPool`，
   新实例求值时先把上一代登记的元素**全部硬停**；② `import.meta.hot.dispose` 正常替换路径硬停整池；
   ③ **运行期审计**——每 1.5s 扫一遍池子，把「非活跃、非淡出、却在响」的元素硬停
   （起播点的 `silenceOtherDecks` 只在有新起播时兑现不变量，审计补上时间维度）。
   两个必须踩过的坑：① 不能把「跨代登记」写成 `import.meta.hot.dispose` 的 `else` 分支——
   dev 下 `hot` 一定存在，写成 if/else 会让它**永远不执行**（网页端一直复现的真凶）；
   ② `IS_DEV` 必须写成 `import.meta.env.DEV`（不加 `?.`），Vite 的 define 是文本替换，
   写成 `import.meta.env?.DEV` 就退化成运行期变量，生产包里那整段 dev 兜底 tree-shake 不掉。
   网页端自查：控制台 `__guaqAudioDebug.dump()` 列出每个音轨（active/fading/paused/src），
   `__guaqAudioDebug.stopAll()` 一键全停。回归验证：`npm run play:verify`
   （可复现时序回放 + 未接线/淡出边界 + HMR 换代清理专项用例）。

6. **每日推荐的策略层全在渲染层，服务端只允许「通用只读端点」**：
   曲库没有 genre 字段，曲风判断仍以「历史曲目 ∩ 网易官方榜」的命中率为主
   （`computeGenreAffinity`，用于界面上的「曲风占比」）；**候选池另有来源**，见下。
   **酷狗「今日风格日推」是曲风位的补充，不是主力**（`server/kugou.ts` → `type=kgStyle`）：
   上游给 18 个风格标签（华语流行/粤语/国风/ACG/摇滚/民谣/嘻哈/电子/R&B/爵士/古典/乡村…）
   + 6 语种 + 6 心情 + 6 场景，每标签每天 28~30 首、匿名可用。**但实测每标签只有 0~2 首
   `pay_type=0`（免费）**，其余是会员曲——本项目没有酷狗账号，取源拿不到地址（`pay_type=0`
   的曲目经 `kugou-meting` 取源 4/4 成功，`pay_type=1/3` 为 0/2）。因此：
   - `fetchKugouStyleSongs` 在**数据入口就丢掉 `pay_type !== 0`**，每批通常只剩 0~2 首；
   - 曲风位 = 酷狗免费曲 + 网易曲风榜（后者主力），`pools.genre` 是两者合并；
   - 标签由 `src/lib/kugouTags.ts` 的 `pickKugouTags` 选：首位按 `zhRatio` 定语种方向
     （≥0.35 华语流行，否则英语流行），其余只在**非语种风格**里按 salt 轮换，并排除
     DJ(S9)/纯音乐(S20)——否则整批会同时出现国语/粤语/日语，或被 remix/器乐占位。
   **不要接酷狗 `/recommend` 的「以歌推歌」**：`recommend_source` 在 `userid=0` 匿名态被服务端
   忽略（5 组不同种子 / `source_type` 返回的首曲完全相同），接进来只会得到「看起来个性化、
   实际是公共流」。同理不要接需要登录的网易 `/v1/discovery/recommend/songs`（匿名返回空数组）。
   **熟悉通道仍是网易搜索**（`searchSongs(name)`）：酷狗搜索结果里主流歌手几乎全是会员曲
   （实测「周杰伦」前 10 条 `pay_type` 全为 3），换过去只会把「能播但一般」变成「好听但播不了」，
   最后落到网易同名重传——那正是「推了播错版本」的来源。

   服务端允许的两个推荐相关端点：`simi` 与 `kgStyle`，特征一致——只读、**必须校验 token**、
   不写任何推荐策略（选标签/配比/排序全在渲染层）。除它们之外不要在 `server/music.ts` 里加推荐代码。
   配额写死在 `recommend.DAILY_QUOTA`（熟悉 2 / 相似 10 / 曲风 4 / 探索 4），
   **单歌手全局限 2 首且统计曲目里所有歌手（含 feat）**——只算第一歌手会出现
   「合作曲里同一个人占三行」，用户视角仍是重复。榜单曲目走 `toplistCache` 两级 TTL
   （曲风榜 7 天、探索榜 1 天），生成结果按「当天日期 + salt」落缓存——**同一天不得重复召回**。
   负反馈（`src/lib/dailyDislikes.ts`，按 `titleArtistKey` 存、30 天 TTL）除了在召回时并入排除集，
   **命中当日缓存时也必须再过滤一遍**：用户完全可能「先看日推 → 点不喜欢 → 重启应用」，
   只做召回侧排除会让这首歌原样端回来，用户视角就是「点了没用」。
   「换一批」必须在**召回层换血**，不是只洗牌：种子从加权 top10 抽 5、熟悉歌手从 top6 抽 2
   （`weightedSample`，由独立的 `recallRand = day#salt#guaq-recall` 驱动），且生成新批前把
   上一批 20 首并入排除集（只排紧邻上一批，累计排除会把相似通道排空）。只改重排的话
   相似候选池恒为 ~15 首，用户看到的就是「换一批大多数相同」。酷狗标签同样由 `recallRand`
   驱动，所以「换一批」会换曲风方向。
   **酷狗候选上桌前必须验证能取到源**（`replaceUnplayableKugou`）：探测 `type=url`（不下载），
   失败的用网易曲风榜候选原地补位。`pay_type` 过滤 + 探测是两道独立的关，缺一道就会让
   「点了播不了」的曲目混进日推。
   **候选进池前必须过两道过滤**：`isUsableKugouSong`（时长 <45s 视为片段）+ `isNonVocalTitle`
   （伴奏/卡拉OK/纯享/翻奏）。`isNonVocalTitle` 内部先做**全角归一化**再匹配，
   否则「(卡拉ＯＫ版）」这类全角标题会漏判（实测漏过一次，日推第 1 首就是卡拉OK版）；
   该函数与 `server/music.ts` 的 `isNonVocalVersion` 同源同口径，**改一处必须同步另一处**。
   **播放失败必须能自愈**：日推每批多排 20 首替补（计划表拼两遍，`RESERVE_SIZE`），
   `engine.ts` 在取源失败分支 `emitPlayFailure`（只加一行，不改播放逻辑），
   `useDailyRecommend` 订阅后调 `swapFailedSong` 原地换歌，并在界面上用中性色提示
   「已换成《Y》」。三条约束：① 订阅方异常必须被吞掉（`playEvents` 内部 try/catch），
   播放提示不能因为推荐模块出错而消失；② 换歌优先选**不同歌手**——同歌手/同版权方的歌
   常常一起失效，用它补位会连着失败两次；③ `breakdown` 不随换歌重算（快照没有逐曲通道），
   界面上「相似 10/曲风 4」可能有 ±1 误差，这是刻意的取舍。
   确认「播不了」的结论写入 `src/lib/daily/playability.ts`（7 天 TTL、上限 500 条），
   下次生成时直接排除。**只信真实取源结果**：实测 `privilege.pl/fee` 与可播性无关
   （热歌榜 `pl=0` 的 6 首抽样全部能播），拿它当筛子会误杀能播的歌。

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

   **`plays` 只统计「有效播放」，`starts` 才是点开次数**（门槛在 `isValidPlay` /
   `playThresholdSeconds`，照 Last.fm 规范：一半时长或 4 分钟取先到者）。
   起播只 `countStart`；`noteProgress`（由 `<audio>` 的 timeupdate 驱动，**按音频时钟增量**）
   判达标后才 `countPlay`。未达标的播放照常把秒数记进 `seconds`，**一条记录都不丢**，
   只是不计入次数——统计页因此同时展示「点开 N 次 · 听完 M 次」。
   日推的画像 `entryWeight` / `heardArtists` / `computeGenreAffinity` 一律只认 `isValidPlay`：
   早前「点开就 plays+1」让 3 秒切走与完整听完等价，误点几次就能把陌生歌手顶进「熟悉歌手」。
   新增的三条回归（`npm run stats:verify` 覆盖）：
   ④ 用墙钟算收听 → 缓冲卡顿、窗口挂起、拖进度条都被当成「在听」，门槛形同虚设；
   ⑤ 在门槛之外另写一份 `seconds > x` → 两处口径迟早分叉（判定只有一个入口）；
   ⑥ `compactDays` 顺手把新字段 `starts` 剥掉 → 「点开 10 次」在精简后变 0。

8. **取源回退的「同名重搜」（`via=netease-alt`）必须逐条甄别版本**：交给 `<audio>` 的
   必须是这首歌的**演唱版**。这条 lane 的失效方式是**静默播错歌**——不报错、体检也过。
   - 背景（实测 2026-11-15）：gdstudio 搜「晴天 周杰伦」返回 20 条，**没有一条是周杰伦原唱**
     （`晴天 (弦乐版)`、`晴天 (钢琴版) [原唱: 周杰伦]`、`晴天 (伴奏)`、各种翻唱）。
     器乐/伴奏版**时长与原曲几乎一致**，所以 `isPreviewSize` 的字节数比值永远判它「完整」；
     旧实现只排除了当前曲目 id，于是「版权受限拿不到原唱」会变成「播放纯伴奏」——
     用户听到的就是「只有伴奏、没有人声」。
   - 四道关，任一不过即弃用（`server/music.ts` 的 `pickAltCandidates`）：
     ① 标题归一化后与原曲完全相等；② 非演唱版标记（`BAD_VERSION_MARKERS` 全文 +
     `BAD_BRACKET_MARKERS` 只查括号内，避免误杀「吉他手」这类真实曲名）；③ **歌手必须有交集**
     （没有它上表 19/20 条都会被放行）；④ 时长接近。③④ 双失守（无歌手且无时长）→ 整条 lane 放弃。
   - 召回分两级：官方 eapi 搜索优先（结果准、带时长），gdstudio 中继仅作兜底；甄别口径只有一份。
   - **同一套「非演唱版」判定有两份实现，改动必须同步**：服务端 `isNonVocalVersion`
     （取源甄别）与渲染层 `isNonVocalTitle`（`src/hooks/player/types.ts`，搜索结果去重时
     防止「晴天 (伴奏)」同键顶掉「晴天」）。跨进程不能共享模块（server 侧带 `node:crypto` /
     `@meting/core`，不能进渲染层 bundle），所以用 `npm run alt:smoke` 拿同一组样例把两处钉住。
   - 排查：`via=netease-alt` / `via=netease-eapi-alt` 命中时主进程会打 `picked=标题 — 歌手`。
     用户反馈「播的不是原唱」时先看这条日志，能直接看出播了谁的哪一版。
   - **同名重搜内部是两层**：候选 id 本来就是网易云 id，先并发取官方 eapi 直链
     （`neteaseEapiUrl`，`via=netease-eapi-alt`），体检命中即返回；全部试听/空源才走
     gdstudio（`via=netease-alt`）。不要退回「只问 gdstudio」——实测 `海屿你` 的 QQ/酷狗
     候选在 gdstudio 上为空源，官方 eapi 225ms 就能给完整直链。
   - **gdstudio 5xx 要重试，且首轮失败后要延迟再试一次**：Cloudflare 503 窗口
     实测比 300ms 长（同一 id 单独请求 3.7s 成功，首轮却连续 503）。`gdJson` 现在最多
     3 次（500ms→1000ms 退避）；第二轮另起一路「延迟 2s 再取」，与同名重搜
     `Promise.race`。网易云当前曲用同 id 重试，QQ/酷狗当前 id 不是网易云 id，
     用**已通过甄别的同名候选第一条**重试。不要把它改成「换一首同名候选」：
     `altCandidates` 会排除当前 id，省掉这一步就会把「自身 id 有源、只是被 503 拦下」
     的歌判成 `preview-only`（实测修复前「天龙八部之宿敌」32.9s 失败，修复后 2.5~8.5s 成功）。

9. **高品质热切只走「同曲、同进度、一次」**：高品质/无损档为了先出声，会先用标准档返回并标
   `degraded=true`；目标档在后台落盘完成后，`audioResolve.ts` 向发起窗口发 `audio:hq-ready`
   （id/source/quality/path）。渲染层只能通过 `preload.onAudioHqReady` 订阅，path 在 preload 内
   立刻包成 `guaq-media://local`，不得把本地绝对路径交给页面。
   `engine.ts` 的 `runHqSwap` 必须同时匹配 `id + source`（同 id 跨平台是两首歌）；切换进度读旧
   deck 的实时 `currentTime`，不能读可能滞后的 state；剩余 ≤5s 不切；切歌/清队列/自动续播用
   generation 作废在途热切；暂停态只换源、不自动恢复播放；任何失败都静默保持标准档。
   共用 `outGate` 没有 per-deck 增益，所以只能「短淡出 → 旧 deck pause → 新 deck 同进度 play →
   淡入」，**不要试图做双 deck 交叉淡化**（会变成两路叠加）。新增起播/切歌路径必须调
   `cancelHqSwap`；改动这条链路后跑 `npm run play:verify` + `npm run hq:verify` + `npm run fx:verify`。

10. **任务栏快捷播控按「汽水音乐 3.7.0 判定链」实现，不是自创布局**。
    判定规格来自其 `main.js.map` 还原的服务端源码（临时副本不进仓库），分成两层：
    `electron/miniGeometry.ts` 只放纯函数（零 Electron/DOM/IO，可在 Node 里单测），
    `electron/miniTaskbar.ts` 只放生命周期与 IPC。以下几条是踩过坑后定下来的，**别改回去**：
    - **只认贴任务栏左/右端的空白候选**（插件层 `findBlanksPhysical` 已把中间缺口 `side:null`
      丢掉）。早期把中间缺口也当选区，停靠窗会横跨在图标之间，NOACTIVATE + 置顶导致那些图标点不到。
    - **候选为空一律 `hide()`**，不许「保留上一轮位置」。任务栏被图标占满时窗口必须让位。
    - **左右两侧都要内缩 `DOCKED_EDGE_MARGIN_DIP`(12)**：left 是 `x += 12, width -= 12`，
      right 是 `x` 不动、`width -= 12`（右缘内缩）。曾经写成「右侧贴右缘不留白」，
      实机断言立刻失败（右缘 1521 ≠ 1536）。
    - **候选变化要稳定化**：本轮枚举结果与缓存不一致时**只调度 250ms 复查、本轮流程继续走**，
      不能 `return` 掉整轮（否则任务栏重排期间窗口会僵在半旧位置）；判空用的是**本轮新值**，
      不是稳定化后的缓存，否则图标刚占满时会多停 250ms。
    - **拖拽与悬停由主进程 16ms 轮询原生光标驱动**（`getCursorPos` + `IsLeftButtonDown` +
      `isHovering`），小窗 HTML 里**不声明 `-webkit-app-region: drag`**、也不用 CSS `:hover`——
      X11/Windows 下 app-region 的拖拽会吞掉点击，且窗口 `focusable:false` 时 CSS hover 与
      鼠标事件都不可靠。吸附判定是**两段式**：先选出最近的可用候选（跳过放不下 nano 的），
      再对该候选算一次 preview/confirm（相交即 confirm，否则按边距 10DIP 确认、99999DIP 预览）。
    - **✕ = 关掉整个功能**（`setEnabled(false)` 落偏好 + 通知托盘重建菜单），不是 hide；
      同时用 `hookWindowMessage(WM_INITMENU)` 主动屏蔽系统右键菜单——汽水刻意不做小窗右键菜单。
      托盘勾选态必须靠 `refreshTrayMiniState()` 同步，否则会出现「小窗已关、托盘仍打勾」。
    - **主题/档位/模式在 `did-finish-load` 后必须重推一次**（`pushAll()`）：窗口是 data: URL
      内联页面，加载前发的 IPC 全丢。preload 路径是 `join(__dirname,'preload.cjs')`，
      任何把主进程游标挪出 `dist-electron` 的做法都会让 preload 静默加载失败——
      窗口照样显示、按钮全死，`npm run mini:smoke` 的页面探针就是为抓这个而存在。
    - 歌词按**行级**实现（GUAQ 只有 LRC，无逐字数据）：本行整行着色、未到本行 start 时宽 0，
      **不做横向滚动**（汽水 KRC 分支才有横向滚动）。
    - `MiniPref` 只持久化 `enabled` + `preferredSide`；**自由态位置一律不存**，重启从 docked 起。
    - 改动这一层后跑 `npm run mini:verify`（纯函数 + 跨文件契约）与 `npm run mini:smoke`（真窗口）。

---

11. **快捷键只有一个真源，且全部为组合键**。
    `src/lib/shortcuts.ts` 的 `SHORTCUTS` 是唯一键位表（含 `scope` / `systemGlobal` / `note`），
    `useGlobalShortcuts` 按 `matchShortcut(e, scope)` 分派，设置页 `ShortcutsSection` 直接渲染
    同一份定义，**不要再手写第二张表**（历史上手写表与实现漂移过：表里写空格播放、实现里还留着按钮例外）。
    单键只保留 **Esc**（取消/关闭）；Space 不再单独播放/暂停，播放统一 `Ctrl+Alt+P`。
    新增/改键只动 `shortcuts.ts` 与对应处理器，然后跑 `npm run shortcuts:verify`——它同时断言
    定义完整性、输入框/文本域/滑杆让位、设置页同源、主进程全局键一致。队列排序走 `scope='queue'`
    （`Alt+Shift+↑/↓`），写作 `aria-keyshortcuts` 时必须与真源一致。

12. **UI 统一走「结构令牌 + ui/ 基础组件」，不要各页再写一套**。
    间距/圆角/字号/控件高度/z-index/焦点环令牌在 `src/styles/index.css` 的 `:root`
    （`--sp-*` / `--r-*` / `--fs-*` / `--ctl-*` / `--z-*` / `--focus-ring`，语义状态色
    `--ok` / `--warn` / `--danger`）；跨页基础件在 `src/styles/ui.css` +
    `src/components/ui/`（`PageHeader` / `Card` / `Button` / `IconButton` / `Segmented` /
    `EmptyState` / `Notice`）。七个页面头统一用 `PageHeader`（标题 20/600 + 可选副标题），
    空态用 `EmptyState`、提示条用 `Notice`、按钮用 `Button`/`IconButton`。
    禁止在组件样式里新写裸 hex；旧页面未迁移的 `.icon-btn` / `.list-retry` / `.empty-block`
    由 `ui.css` 末尾的兼容层接到令牌，迁移完成后再删旧规则。
    改完至少用 1460 / 1180 / 1024 三档宽度走查页面头、按钮与空态，并检查自定义背景下的可读性。

13. **队列是「正在播放列表」，四档模式各有唯一语义**（v1.13.0 起，对齐网易云/酷狗）。
    `PlayMode` = `order`（顺序播放，**到队尾就停**）/ `repeat`（列表循环，回卷）/ `shuffle` / `loop`。
    这四档不是同一段代码换参数，回卷边界写在四个地方，**改一处必须四处对齐**：
    `pickNext`（自然播完/出错续播）、`next`/`prev`（手动切歌，顺序播放两端只提示不绕回）、
    `peekNextSongs`（预取，顺序播放队尾返回空）、`queueStore` 的 `removeFromQueue`/`removeManyFromQueue`
    （顺序播放删当前曲后不得把 `queue[0]` 当续播目标）。历史上 `order` 曾取名「顺序播放」却取模回卷，
    名实不符，用户看到的就是「播完永远不停」。
    入队有两条语义，不要合并：`addToQueue` 追加队尾；`playNext`（`queueStore.insertPlayNext`）
    **插到当前曲之后**（已在队列则移过去）。UI 上搜索 / 排行 / 日推的歌曲行只保留
    `playNext` 入口（v1.14.0 收起「加入队列」按钮），`addToQueue` 仍是数据层能力，
    `queue:verify` 的相应用例保留，不要因为入口收起就删底层函数。
    随机模式下 `insertPlayNext` 必须用 `placeAfterCurrent` 改写 `shuffleOrder`，
    否则用户点的「下一首」会被随机序列吞掉；序列长度对不上时置空、交给 `shufflePickIndex` 重建。
    点单曲（搜索/排行/统计行）= `playSong`（队列**重置为这一首**）；队列内点歌、失败重试、
    自动续播仍走 `loadAndPlay(song, undefined, true)`（不重置队列）；整张列表播放走
    `loadAndPlay(song, list, true)`。模式文案/切换顺序只在 `src/lib/playMode.ts`，界面不要再手写。
    模式已落盘（`guaq.mode`），改动 `PlayMode` 时同步 `persistence.loadMode` 的白名单。
    改动这层后跑 `npm run queue:verify`（含 `insertPlayNext` 与洗牌优先级的真实数据层用例）。

14. **跨源兜底源（`server/sources/`）是「并发竞速 + 各源自甄别」，加源只动这一层**。
    契约见 `sources/types.ts`（`MetaSource.resolve` 返回 null 即失败，**不许抛**），
    注册只需在 `registry.ts` 的 `META_SOURCES` 加一行，**不要**在 `music.ts` 里再加分支。
    竞速语义（v1.13.0 起）：`resolveByMetaSources` 把所有源同时发起、**谁先给出通过自检的
    结果就用谁**；数组顺序只影响调试阅读。旧实现串行 await，酷我 8s 超时 + B 站 6s 会串成
    14s，把「本来 1s 能出声」的歌拖成十几秒（日推的可播性探测就是逐首走这里）。
    **现役只有一个源**：酷我（`kuwo.ts`），完整 mp3，「标题完全相等 + 歌手交集 + 时长接近」
    三重严格匹配。
    B 站（`bilibili.ts`）已按用户决策整体禁用（v1.14.0）：其「标题包含曲名 + 歌手子串包含」
    对非热门歌手几乎必中翻唱 / 现场首唱 / 歌词搬运，标记词无法穷举；宁可报「无源 / 试听片段」
    也不播错歌。文件与 `audioCache` 的 Referer 规则、`mediaProtocol.sniffAudioMime()` 的
    AAC/MP4 嗅探均保留未删，**重新启用前必须先收严甄别**——不要因为代码还在就以为它仍在竞速。
    B 站音轨落盘是 AAC/MP4（`ftyp` 头）而缓存槽位仍叫 `.mp3`，这是恢复该源时必须保留的
    MIME 约束：类型要按文件头嗅探，写死 `audio/mpeg` 会让文件完整却 `SRC_NOT_SUPPORTED`。
    改动这层后跑 `npm run resolve:verify` + `check` + `lint`。

15. **收藏页的删除必须确认，批量操作走数据层批量函数**。
    `LikesPage` 行尾删除（取消收藏 / 移出歌单）与批量删除都先经 `useConfirm`（Promise 风格）
    说明影响范围，♥ 切换收藏保持一键；多选态复用队列页的 `.row-check/.row.multi/.row.sel`，
    页头五个图标按钮与弹层 `.pl-menu/.pl-pop`，切歌单时清空勾选防止跨单误操作。
    批量变更不要逐首调用单曲函数：用 `queueStore.addManyToQueue`（经 `engine.addManyToQueue`
    补「无在播则开播」）、`library.addManyToPlaylist / removeManyFromFavorites /
    removeManyFromPlaylist`，按复合主键去重、只持久化一次标脏一次。

16. **云同步按 7 天窗口批量发，手动路径一律返回真实结果**。
    `cloudSyncThrottle.ts` 是唯一阈值真源（7 天间隔 / 窗口 +1 天 / 首次补 180 天历史），
    由 `npm run sync:verify` 把守；`useCloudSync` 的 `pushNow` / `syncNow` / `backfillNow`
    统一返回 `SyncOutcome`，**所有 early return 都要带原因**——账号面板据此区分
    「跳过 / 成功 / 失败」，绝不能再出现断网也显示「已同步」的假成功。
    退出登录前先 `syncNow(true)`，失败只做二次确认、不硬拦人；备份写 blobs 后顺手刷一次
    资料行计数（实例已唤醒，属热请求）。改动这层后跑 `npm run sync:verify` + `check` + `lint`。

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
| 高品质热切 | `electron/audioResolve.ts`（`audio:hq-ready`）+ `electron/preload.ts`（`onAudioHqReady`）+ `src/hooks/player/engine.ts`（`runHqSwap`） |
| 队列排序 | `src/hooks/player/queueStore.ts` + `queueOrder.ts`（拖拽/键盘排序，随机模式重映射洗牌序） |
| 队列模式与入队语义 | `src/lib/playMode.ts`（四档文案 + 切换顺序，唯一真源）+ `queueStore.insertPlayNext` / `engine.playNext`（下一首播放）+ `engine.playSong`（单曲重置队列） |
| 账号/云同步 | `electron/cloudAuth.ts` / `cloudClient.ts` / `cloudHost.ts` / `cloudSync.ts` + `src/hooks/useAccount.ts` / `useCloudSync.ts` |
| 云同步节流 | `src/lib/cloudSyncThrottle.ts`（7 天间隔 / 8 天窗口 / 首次 180 天，纯函数）+ `scripts/sync-throttle-verify.mjs` → `npm run sync:verify` |
| 版本更新提示 | `electron/updater.ts`（静态站点 `version.json`，8s 超时、失败静默）+ `electron/version.ts`（数字段比较 / https 白名单 / 整份校验）+ `src/hooks/useUpdate.ts` + `src/components/UpdateBanner.tsx` |
| 发版清单生成 | `scripts/release-version.mjs` → `npm run release:version`（写 `deploy/site/public/version.json`）；自检 `scripts/update-verify.mjs` → `npm run update:verify` |
| 迷你任务栏 | `electron/miniTaskbar.ts` + `src/components/MiniTaskbarBridge.tsx` |
| 迷你任务栏 · 几何判定 | `electron/miniGeometry.ts`（档位/停靠矩形/稳定化/吸附，纯函数） |
| 迷你任务栏 · 小窗 UI | `electron/miniWidgetHtml.ts`（`miniHtml()` / `previewHtml()`，data: URL 内联页） |
| 迷你任务栏 · 原生能力 | `packages/electron-taskbar-widget/index.cjs`（koffi：任务栏矩形/空白格/光标/置顶） |
| 迷你任务栏 · 自检 | `scripts/mini-verify.mjs` → `npm run mini:verify`；`scripts/mini-window-smoke.mjs` → `npm run mini:smoke` |
| 自定义协议/代理 | `electron/mediaProtocol.ts` |
| 构建配置 | `vite.config.ts`、`scripts/build-electron.mjs` |
| 诊断入口 | `scripts/diagnose-playback.mjs`（开发）→ `diagnose-standalone.mjs`（核心） |
| 音效链引擎 | `src/lib/audio/fxChain.ts`（建图/setter/旁路/降级）+ `fxPresets.ts`（频点与预设数据） |
| 音效设置 store | `src/hooks/useFxSettings.ts`（模块级 + localStorage，setter 命令式驱动 FxChain） |
| 音效菜单 UI | `src/components/FxMenu.tsx`（入口在 `NowPlaying` 的 `.np-controls`，AppearanceMenu 右侧） |
| 播放并发验证 | `scripts/playback-race-verify.mjs` → `npm run play:verify`（可复现时序回放 engine 的 deck 状态机） |
| 快捷键真源 | `src/lib/shortcuts.ts`（`SHORTCUTS` / `matchShortcut` / `formatKeys`，15 条组合键 + Esc） |
| 快捷键分派与自检 | `src/hooks/useGlobalShortcuts.ts` + `scripts/shortcuts-verify.mjs` → `npm run shortcuts:verify` |
| UI 令牌与基础件 | `src/styles/index.css`（`:root` 结构令牌）+ `src/styles/ui.css` + `src/components/ui/` |
| 音效链验证 | `scripts/fx-verify.mjs` → `npm run fx:verify` |
| 取源版本甄别 | `server/textMatch.ts`（唯一口径）+ `src/hooks/player/types.ts`（`isNonVocalTitle`，渲染层同口径） |
| 跨源兜底源 | `server/sources/registry.ts`（并发竞速，加源只改数组）+ `kuwo.ts`（酷我，现役）；`bilibili.ts` 已禁用、文件保留 |
| 版本甄别自检 | `scripts/alt-pick-smoke.mjs` → `npm run alt:smoke`（喂真实上游快照，断言伴奏/翻唱不会当选） |
| 取源回退链自检 | `scripts/resolve-fallback-verify.mjs` → `npm run resolve:verify`（假上游跑真实 `handleMusicRequest`：2a 官方 eapi 兜底 / 2b 5xx 重试 / 2c 延迟重试与重搜并行） |
| 每日推荐 · 画像/重排（纯函数） | `src/lib/recommend.ts`（完播权重、曲风占比、同歌手打散、探索位、种子 PRNG） |
| 每日推荐 · 编排与当日缓存 | `src/lib/dailyRecommend.ts`（四通道召回 + 缓存 + salt 换一批；酷狗候选含可播性探测） |
| 每日推荐 · 酷狗风格标签 | `src/lib/kugouTags.ts`（18 个风格标签表 + 按语种/轮换选标签，纯函数） |
| 每日推荐 · 酷狗日推服务端 | `server/kugou.ts`（android 签名 + `/everydayrec.service/everyday_style_recommend`，只读） |
| 每日推荐 · 榜单缓存 | `src/lib/toplistCache.ts`（曲风榜 7 天 / 探索榜 1 天） |
| 每日推荐 · UI | `src/components/DailyPage.tsx` + `src/hooks/useDailyRecommend.ts` |
| 每日推荐 · 可播性缓存 | `src/lib/daily/playability.ts`（7 天 TTL，只信真实取源结论） |
| 每日推荐 · 换歌策略 | `src/lib/daily/swap.ts`（纯函数：优先不同歌手的替补） |
| 每日推荐 · 打分与分档洗牌 | `src/lib/daily/score.ts`（四维加权 + 0.4 分档，档间有序、档内 salt 洗牌） |
| 每日推荐 · 通道健康 | `src/lib/daily/channelHealth.ts`（连续 2 天零召回才衰减，恢复即复位） |
| 播放失败事件 | `src/lib/playEvents.ts`（引擎单向广播，日推订阅，避免反向依赖） |
| 每日推荐 · 自检 | `scripts/daily-verify.mjs` → `npm run daily:verify`（零网络纯函数） |
| 每日推荐 · 端到端 | `scripts/daily-e2e.mjs` → `npm run daily:e2e`（走真实上游，打印各通道产出与来源分布） |
| 频谱频段映射 | `src/lib/audio/spectrumBands.ts`（对数 40Hz~16kHz + 粉噪补偿 + 静音门控，纯函数） |
| 频谱映射自检 | `scripts/spectrum-verify.mjs` → `npm run spectrum:verify` |
| 听歌统计存档 | `src/lib/playStats.ts`（`days` 只存 plays+seconds，曲目身份由 `total` 经 `hydrateDay()` 补齐） |
| 统计存档自检 | `scripts/stats-verify.mjs` → `npm run stats:verify` |
| 云后台建表/迁移 | `docs/cloud-schema.sql`（**幂等，可无限次整段重跑**；改 schema 只在末尾追加新段，勿删表重建） |
| 云后台体检 | `scripts/db-check.mjs` → `npm run db:check`（**纯只读**：表/字段/行数/最近写库时间；验证用它，不要靠重跑 DDL） |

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

# 播放并发验证（约 10 秒，零网络、零音频设备）：把 engine.ts 的 deck 状态机搬到 Node，
# 用可控的假 <audio> + 可控取源/建图时序随机交错跑几百轮，检测「两个 deck 同时出声」，
# 并带未接线/淡出边界专项用例。改动 deck 池、fadeOutAndRelease、startPlayback 后必跑。
npm run play:verify
npm run play:verify -- 800        # 自定义轮数

# 高品质热切事件自检（约 1 秒，零网络、零 Electron）：用假上游跑「标准档先到 → 目标档后台落盘」，
# 断言只在降级路径发一次 audio:hq-ready；标准档、窗口销毁、目标档失败都不发。
npm run hq:verify

# 队列排序纯函数自检（约 1 秒，零网络、零 DOM）：覆盖原位/目标消失/随机模式洗牌序保持/跨平台同 id。
npm run queue:verify

# 快捷键自检（约 1 秒，零网络）：定义完整性、组合键匹配、输入焦点让位、设置页同源、主进程全局键。
npm run shortcuts:verify

# 任务栏播控自检（约 2 秒，零 Electron）：几何纯函数（档位门槛/停靠矩形/12DIP 边距/
# 稳定化/两段式吸附/把手命中）+ 跨文件契约（preload ↔ d.ts 方法表、小窗 HTML 调用的方法是否都存在、
# 推送通道是否有订阅、内联脚本能否解析）+ 实机任务栏几何。改 miniGeometry / miniWidgetHtml /
# miniTaskbar / preload 的 mini 段后必跑。--dump 可打印当前任务栏与候选。
npm run mini:verify

# 任务栏播控真窗口冒烟（约 3 秒，**需要真实桌面会话**）：不抢单实例锁、userData 指临时目录，
# 可以和你正在跑的 dev:desktop 并存。验「窗口是否真的落在任务栏带内、是否可见、淡入是否跑完、
# preload 是否真的注入（没注入时界面正常但按钮全死，只有这个探针能发现）」。
# 只改纯函数跑 mini:verify 就够；动了窗口构造/preload 路径/呈现状态机再加跑它。
npm run mini:smoke
npm run mini:smoke -- --keep    # 跑完不退出，肉眼确认效果（Ctrl+C 结束）

# 频谱频段映射自检（约 1 秒，零网络、零音频设备）：用合成频谱量化「高频柱子有没有内容 /
# 会不会跟音乐变化 / 静音时会不会被补偿抬起来」。改动 spectrumBands 或 readSpectrumBars 后必跑。
npm run spectrum:verify

# 听歌统计存档自检（约 1 秒，零网络、零 DOM）：用合成旧格式存档验证精简逻辑——
# 「不删任何记录 / total 与 hours 一字不动 / 精简后展示仍能补齐曲名封面 /
# 连续天数不归零 / 重复调用不重复写盘」。改动 playStats 的结构或 compactDays 后必跑。
npm run stats:verify

# 每日推荐纯函数自检（约 2 秒，零网络、123 项）：完播判定 / 曲风占比 / 同歌手打散 /
# 探索位落点 / 同日可复现 / 打分分档洗牌 / 通道熔断。改动 daily/ 或 recommend.ts 后必跑——
# 这类问题不会抛异常，只会让推荐「看起来变差」。
npm run daily:verify

# 取源版本甄别自检（约 1 秒，零网络）：喂 gdstudio「晴天 周杰伦」的真实快照（20 条里
# 没有一条原唱），断言伴奏/纯器乐/翻唱一律不当选，同时把服务端 isNonVocalVersion 与
# 渲染层 isNonVocalTitle 钉在同一套样例上。改动 pickAltCandidates / 标记词表后必跑——
# 这类失效是静默的：代码跑通、体检通过，只是用户听到纯伴奏。
npm run alt:smoke

# 取源回退链自检（约 10 秒，零网络）：替换 globalThis.fetch 造假上游，跑**真实**
# handleMusicRequest（eapi 的 POST body 会解密出 ids，按 id 给不同响应），断言四条契约——
# ① 第一轮命中不触发同名重搜；② 2a 官方 eapi 命中后不再问 gdstudio；③ 2b 只对 5xx 重试
# （3 次、500+1000ms），4xx 不重试；④ 2c 延迟 2s 的重试与重搜并行、先命中先返回。
# 改动 type=url 的 lanes 顺序、gdstudioUrl 的重试策略、lateGd 或分批并发后必跑——
# 这类失效是静默的：不抛错，只是变慢、或把「有源」判成「没版权」。
npm run resolve:verify

# 版本更新提示自检（约 1 秒，零网络）：版本按数字段比较、下载地址只放行 https、清单字段
# 不全时整份丢弃；加 --remote 会顺带校验线上 version.json（需能访问静态站点）。
npm run update:verify

# 云端上报节流自检（约 1 秒，零网络）：7 天间隔 / 8 天窗口 / 首次 180 天历史、
# 时钟回拨与月度成本推演。阈值错了不会报错，只会默默烧钱；改动 cloudSyncThrottle 必跑。
npm run sync:verify

# 发版清单：按 package.json 版本 + git remote 生成 deploy/site/public/version.json，
# 并打印打 tag / 上传 Release / 重新部署站点的步骤（不会自动上传、不碰云开发）。
npm run release:version -- --note "修复…"

# 云后台体检（约 2 秒，纯只读、一个字节都不写）：走 PostgREST 查三张表是否齐全 /
# 字段是否完整 / 有多少行 / 最后一次写库时间。**验证 schema 用这个，不要重跑建表 SQL**——
# 每跑一次 DDL 都会唤醒冷实例并让 PostgREST 重载 schema 缓存，免费体验版 3000 点/月很吃紧。
npm run db:check

# 本地数据迁移/账号分仓自检（零网络）：验证 key 加 @uid 后缀、登录前数据认领与重复执行安全。
npm run migrate:verify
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

6. **不要做迁移类大改**：本项目已稳定运行（v1.10.0）。在没有明确需求时，不要：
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
- **「只有伴奏 / 人声不是原唱」是另一类问题，不是体检能发现的**（伴奏版时长与原曲一致，
  `isPreviewSize` 一定放行）：先看日志里 `via=netease-alt` 与 `picked=标题 — 歌手`，
  它直接说明播了谁的哪一版；再把该版本加进 `scripts/alt-pick-smoke.mjs` 的快照作为回归。
  规则见「关键架构约定」第 8 条。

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
