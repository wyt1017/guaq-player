# Mineradio 内存管理 / 系统释放 / 缓存存储 / 后台压缩 调研报告

> 调研对象：GitHub 上的 Mineradio 系列仓库（沉浸式本地音乐播放器，Electron 技术栈）
> 重点仓库：`oirge/Mineradio`（TypeScript 二次重写版，维护最活跃，已迭代到 v2.5.4）
> 上游原版：`XxHuberrr/Mineradio`（已暂停，11.3k★）
> 调研时间：2026-10-30
> 目的：为 GUAQ 播放器提供内存 / 资源 / 缓存 / 后台处理方向的借鉴参考

---

## 0. 仓库地图（为什么选 oirge/Mineradio）

Mineradio 是一个以"电影镜头 + 粒子视觉 + 歌词舞台 + 3D 歌单架"为核心的沉浸式音乐播放器，原作者 XxHuberrr，目前有一批二次开发分支。与内存治理相关的仓库：

| 仓库 | 语言 | 状态 | 内存相关工作 |
|---|---|---|---|
| **oirge/Mineradio** | TypeScript | 活跃（v2.5.4） | 最全：blob 泄漏修复、SQLite 缓存回收、空闲资源释放、GPU 守护、迷你窗状态缓存 |
| XxHuberrr/Mineradio-paused | — | 已暂停（11.3k★） | 上游基础 |
| maojunzc/Mineradio | — | 维护中 | 本地扫描 / 管理 |
| ShijingYangwow27/Mineradio--macOS | — | macOS 适配 | 透明窗口 GPU 相关 |
| GuKai0723/--Mineradio | — | 1.1.0 纯净包 | — |

**本报告所有结论均来自 `oirge/Mineradio`**，源码入口：
- 主进程：`desktop/main.js`、`desktop/local-library-store.js`、`desktop/mini-player-state-cache.js`、`desktop/gpu-guard.js`
- 渲染层：`public/app.js`、`public/index.html`、`public/desktop-lyrics.html`
- 架构文档：`.context/architecture/mineradio-player-performance-seams.md`、`AGENTS.md`、`CHANGELOG.md`

> 一句话结论：Mineradio 的"压缩"不是数据压缩（gzip/协议压缩），而是 **内存压缩 = 减少短命对象分配 + 零拷贝视图 + 分块缓冲复用**；再配合一整套 **后台异步 / 批处理 / 节流 / 并发池** 把重活移出主线程。这正是本项目要借鉴的"后台压缩等等"。

---

## 1. 内存管理（Memory Management）

### 1.1 Blob / Object URL 生命周期（最关键的一次泄漏修复，v1.2.53）

**问题**：本地歌曲与本地封面通过浏览器 `File` 对象生成 `blob:` 地址。

- `ensureLocalSongUrl` 对拖拽 / 选择进来的 `File` 调 `URL.createObjectURL`，把地址写入 `song.localUrl`；本地封面同理写入 `localCoverObjectUrl`。
- `handleLocalFolderFiles` / `handleFiles` 用**新数组整体替换** `localLibrarySongs` / `playQueue` 时，旧歌曲对象被丢弃，但其 `blob:` 句柄从不 `revokeObjectURL`。
- 反复重导入 → 不断累积 detached blob → **长会话内存持续增长**。

**修复**：新增 `revokeDiscardedLocalSongObjectUrls`，核心是"保留集"算法：

> 整批替换前，汇总"新曲库 + 存活歌单"仍引用的 `blob:` 地址作为**保留集**；
> 只撤销被丢弃且无存活引用的地址；
> - 跨列表共享同一 URL 时不误撤销；
> - 持久地址（`http` / 自定义协议）与空值不动；
> - 重复地址只撤销一次。

配套 5 条回归测试（`tests/local-media-object-url-revoke.test.js`）。

> **GUAQ 借鉴**：`src/lib/mediaUrl.ts` 与 `electron/audioResolve.ts` 处理本地音频 / 封面时，凡用 `URL.createObjectURL` 的地方都必须成对 `revokeObjectURL`，且曲库 / 歌单整体替换时要算"保留集"，否则长会话泄漏。

### 1.2 渲染层状态引用释放（MiniPlayerStateCache）

`desktop/mini-player-state-cache.js` 的 `MiniPlayerStateCache` 在主进程持有迷你窗状态。`setEnabled(false)` / `setResident(false)` / `setMode('compact')` 都立即替换为 `createEmptyMiniPlayerState()`，**释放全部歌曲与封面 data URL 引用**（封面上限 `MAX_MINI_PLAYER_COVER_LENGTH = 8MB`）。

```js
setResident(resident) {
  this.resident = this.enabled && !!resident;
  if (!this.resident) this.value = createEmptyMiniPlayerState(); // 立即释放引用
}
```

同时 `normalizeMiniPlayerThemeVars()` 对主题变量做清洗：限 64 个 `--th-*`、值长 ≤ 200、过滤 `url()` / `@import` / `javascript:` 注入，防止迷你窗渲染进程拉远端资源。

### 1.3 显存 / 图层生命周期

来自 `AGENTS.md` 的约束铁律：

- 切走预设时**整层释放显存**，冷启动停在预设 5 时一个实例都不分配（v1.8.8）。
- `dispose()` **立即释放**详情并**作废异步令牌**（不是淡出），防止迟到回调写已销毁对象（v2.0.7）。
- 预设 8 下把封面粒子整层收起（`particles.visible = false`）（v1.8.9）。

### 1.4 预分配避免 GC 抖动

`sonicTopographyCtx` 在模块**外**预分配、逐帧只填字段，60fps 下不造垃圾；模块从不读 `ctx.screenHeight` / `ctx.dpr`，也不往 ctx 里加没人用的字段（v1.8.8）。

---

## 2. 系统释放（System Resource Release）

### 2.1 空闲运行时资源释放（idle-runtime-resource-release.test.js）

空场背景的 Canvas 在空闲时完整释放：

- `releaseIdleGuideCanvasResources()`：释放 backing store（canvas 尺寸重置为 1×1）、移除 `resize` 监听、`cancelAnimationFrame`、清定时器、清空粒子数组、ctx 置 null、`idleGuideW/H` 置 0、`idleGuideCanvasActive = false`。
- `scheduleIdleGuideFrame`：RAF **单飞**（重复调度只排一帧）。
- `releaseUiSfxContext()`：空闲 **5s**（`UI_SFX_IDLE_RELEASE_MS`）后只释放当前 `AudioContext` 和 noise pool，且做**所有权校验**——旧 context 不得关闭新 context，防误关。

**门禁**：`scripts/test-mini-player-memory.ps1` 纯 AST 静态检查"窗口销毁 + 状态缓存释放"接缝是否存在，且**禁止脚本启动 GUI/进程**——不跑 Electron 也能卡住内存释放回归。

### 2.2 定时器 unref 与窗口 closed 清理

所有定时器 `.unref()`（不 unref 会把进程按住 6 秒不退）；窗口 `closed` 时两个定时器 + 失败计数一起清（v1.9.3）。

### 2.3 桌面歌词单 RAF + 单 timer 所有者

`public/desktop-lyrics.html` 必须保持**单个 RAF + 单个空闲 timer 所有者**。`scheduleNextDraw` 先检查 `overlayDrawFrame`；`visibilitychange` 恢复时先 `cancelScheduledDraw()` 再重排，否则快速前后台切换会叠出多条绘制链（CPU 卡顿真因之一）（v2.5.4）。

### 2.4 窗口 / 渲染进程轻量恢复（invalidate vs reload）

`webContents.invalidate()`（强制重画，便宜，**不打断播放**）与 `reload()`（重建渲染进程，不动窗口位置/置顶）是两条不能混的路。`reload()` 只用于真加载失败 / 渲染进程死；`unresponsive` 故意只记日志不重载（卡一下通常自己缓过来，重载反而弄丢播放状态）（v1.9.3）。

`desktop/desktop-lyrics-recovery.js` 的恢复有 **3 次重载预算**，连续健康 60 秒才补齐，避免 load→crash 刷额度；关闭 / 旧窗口 / 退出后迟到回调不得复活。

### 2.5 GPU 守护（gpu-guard.js，解决 GPU 内存与稳定性）

三档 `default` / `compatible` / `software`：

- 连续 **2 次** GPU 进程异常退出（10 分钟窗口内）才降一档（`DEFAULT_GPU_FAILURE_THRESHOLD = 2`）。
- 软件档冷却后试运行 `compatible`（首次 24h、重试 7d 冷却）；**次数只决定冷却、不永久停用**——驱动更新或临时故障消失后仍有自动恢复机会（`GPU_RECOVERY_STABLE_MS = 2min` 稳定才保存）。
- 换版本保留已稳定档位、只重置失败计数，避免"更新后退回硬件 GPU → 崩溃 → 一直重启"的连环。
- 高风险开关（`ignore-gpu-blocklist`、`force_high_performance_gpu`）默认不加，仅环境变量 opt-in——双显卡 / 虚拟显示器上会造成跨适配器呈现、透明窗口黑屏卡顿。
- 正常退出 / 被 kill 不算故障、不降档（`shouldCountGpuFailure`）。

---

## 3. 缓存存储（Cache Storage）

### 3.1 SQLite 曲库索引缓存回收（local-library-store.js）

`trim(payload)`：LRU 回收封面 / 歌词缓存（按 `maxAge`、`record` 上限、`bytes` 上限删除）。**关键点是保留集**：

```js
// protectedKeys = 正在播放曲目
for (const rawKey of protectedKeys) {
  touchAsset.run(now, key);   // 先把 saved_at 顶到当前时间
  touchLyric.run(now, key);
}
```

保证"正在播放的歌不会被自己触发的这次回收清掉"。

### 3.2 容量上限常量（写死，防无限膨胀）

```js
LOCAL_LIBRARY_CACHE_MAX_AGE_MS   = 180 * 24 * 60 * 60 * 1000; // 180 天
LOCAL_LIBRARY_ASSET_MAX_RECORDS  = 48000;
LOCAL_LIBRARY_ASSET_MAX_BYTES    = 256 * 1024 * 1024;          // 256 MB
LOCAL_LIBRARY_LYRIC_MAX_RECORDS  = 48000;
```

### 3.3 nextSyncStamp 高水位（防止误删 / 漏删）

每个曲库根在内存用 `Map`（`syncStampByRoot`）维护高水位时间戳。清理已删文件用 `DELETE FROM files WHERE root_id=? AND seen_at<>?`，把本轮时间戳当"扫描代号"。原先用 `Date.now()`，Windows 上粒度十几毫秒会导致两次扫描同刻、上一轮残留行躲过删除（**CI 真漏过一次 `removed` 应为 1 却是 0**）；改为 `max(now, 高水位+1)`，时钟回拨也安全。

### 3.4 Prepared Statement 缓存

`prepare(sql)` 用 `statementCache` 缓存编译好的 statement。曲库同步同一条 SQL 跑几万次，避免重复 `prepare` 白烧 CPU。

### 3.5 封面 BLOB 落盘（省磁盘）

封面以 **BLOB 落盘**（`writeAssetRecord`），不再按 base64 文本存，磁盘占用少约 1/3；`splitCoverDataUrl` 拆 MIME + 二进制，渲染层拿到的形状与旧 IndexedDB 记录一致。

### 3.6 内容寻址缓存（避免重复计算）

- LLM 译文行内容寻址缓存（`mineradio-lyric-llm-translation-v1`）：命中直接 attach，同一句永不重翻；空译文写空串缓存防止失败行无限重试。
- 本地曲库索引**按根保存**（`scheduleIndexForAllRoots` → `scheduleLocalLibraryIndexSave(root, 那一根的歌)`），绝不把合并后的整库写进某一个根。
- 用户状态写盘 120ms 防抖（`saveListenStatsState` → `scheduleLocalUserStateWrite`）。

### 3.7 整机备份排除可重生成缓存

`v1.8.1` 整机备份**默认不备份**音频文件、封面缓存、临时文件（封面 / 节拍图等能重新生成的缓存不进去）；曲库快照、索引、队列、会话、断点续播这些指向旧路径的临时文件也不进去，导入时抹掉本机旧值。几万首歌的备份也就几 MB；导入文件大小上限 64 MB。

### 3.8 更新安装包自动回收（v2.4.9）

应用内更新下载的安装包不再无限堆积：启动和发起下载前自动清理比当前版本旧的安装包和校验失败残留；当前版本、待安装新版本及其续传进度一律保留。

---

## 4. 后台压缩 / 后台处理（Background Processing & Allocation Compression）

> 这里的"压缩"指 **内存压缩 / 零拷贝 / 少分配**，加上 **后台异步 / 批处理 / 节流 / 并发池**。全部来自 `.context/architecture/mineradio-player-performance-seams.md` 与 `AGENTS.md`。

### 4.1 切歌路径与元数据解析分离

> "切歌时先更新队列状态和 audio source，再后台执行 `ensureLocalMetadataForSong()`；元数据完成后刷新控制台、队列、Home 和系统媒体信息。"

陷阱：切歌路径**不能等待**本地元数据标签解析完成再设 audio source，大 FLAC / 机械硬盘 / 冷缓存会直接拉长"点歌到出声"。

### 4.2 启动延迟重型 I/O 补水

> "启动恢复或大曲库未变化时，先渲染播放队列和恢复播放会话，再延迟调用 `hydrateLocalAssetCacheForSongs()`；后台封面 / 歌词任务在恢复阶段减少中途 UI 刷新。"

### 4.3 大文件标签范围读取批处理合并（内存峰值控制）

`readLocalFileBytes()` 必须通过 `localFileRangeReadBatches` 合并同文件、同起点的排队 / 在途请求：同一事件轮读取最大结束偏移，较小请求只取共享结果的 `subarray` 视图；批次在成功 / 失败后必须先从全局表移除，**不得把 32–48 MiB 原始标签字节变成长期缓存**。

### 4.4 TypedArray 视图复用（零拷贝 Blob）

> "MP3 APIC、ID3v2.2 PIC 和 FLAC PICTURE 构造 Blob 时必须使用 `bytes.subarray(start,end)`，保持图片 MIME、边界和字节不变并复用完整标签 backing buffer。Blob 会取得稳定字节快照。"

### 4.5 分块缓冲复用（避免大 Buffer / Base64 峰值）

`readLocalFileBytes()` 使用 **768 KiB 复用 Buffer** 分块读取并返回 `base64Chunks + byteLength`；`base64ChunksToBytes()` 只预分配一个最终 `Uint8Array`，逐块解码写入并严格校验总长度。绝不恢复完整范围 Buffer、单个 base64 大字符串或整段 `atob`。

### 4.6 后台歌词禁止全量预载

> "全曲库调用 `hydrateLocalAssetCacheForSongs()` 时必须传入 `{ includeLyrics:false }`；歌词只允许由 `hydrateLocalLyricCacheForSong()` 在实际播放时按单曲恢复，后台未播放歌曲不得预载歌词。"

### 4.7 并发池与批处理（探测 / 翻译）

- 本地文件探测 Worker 池：`LOCAL_LIBRARY_PROBE_MAX = 2000`（截断回 `truncated:true`）、`CONCURRENCY = 8`、渲染层按 `BATCH = 400` 切批（900 首用例钉 `[400,400,100]` 三批）（v1.8.4）。
- 歌词 LLM 翻译异步批处理：`scheduleLyricLlmTranslation` 在 `translationMode` 激活 + 缺译文 + miss 冷却 10 分钟门控 → 900ms 后 `runLyricLlmTranslation` 分批（**24 行 / 批**）（v2.0.10）。
- 后台任务令牌校验：`startLocalLibraryBackgroundProcessing()` 每次调用必须先取消旧定时器并递增 `localLibraryProcessToken`；串行 worker 在单曲 I/O 返回后再次校验令牌，旧任务不得写进度或刷新界面。

### 4.8 节流：命名 RAF / 单任务 tick / 轮询降频 / 帧率自适应

- 同帧 UI 任务合并：新增任务优先 `scheduleNamedAnimationFrame(key, fn)`，同一 key 只保留最后一次；队列刷新走 `safeRenderQueuePanel()` 合并到命名 RAF。
- 系统媒体信息位置同步： `updateSystemMediaSessionPosition()` 读取前先 900ms 节流判断。
- 播放 tick 单任务自调度：真实播放按 **280ms** 重排，暂停 / 结束 / 空源时清除，普通隐藏时不保留定时器，恢复可见时立即启动。
- 渲染帧率自适应：可见空闲按画质档位取 30 / 24 FPS（节能 24）；稳定播放按档位限帧（默认 60、节能 48、极致 0 跟随显示器）。
- 更新面板轮询：打开实时，关闭降到 1.5s，深后台降到 5s，重新打开立即刷新（服务端任务不随 UI 降频取消）。

### 4.9 后台渲染暂停（降低 CPU / DOM 开销）

- 切换到 Folia 后**暂停隐藏的 Mineradio 队列渲染**，回到原界面再合并补刷（v2.4.1）。
- 音频桥接移除未使用的时域采样传输，减少跨窗口数据开销（v2.4.1）。
- 后台封面分批到达时，墙面只重算变动的卡片（v2.4.2）。
- 主队列 / 迷你队列增量渲染：切歌只切"正在播放 / 下一首"类名，单曲封面就绪只替换对应行，**不再每次整表重建几百行 `innerHTML`**，消除大队列切歌和封面批量就绪时的主线程长任务与解码闪烁（v2.1.7）。

### 4.10 热路径少分配（字符串累加 / 游标淘汰）

- 队列 / 搜索结果 DOM 签名用字符串累加，不在热路径里 `slice().map().join('')`。
- FIFO/LRU 队首淘汰用 **head 游标推进**，阈值后原地压缩数组；统计读 active count 而非原始数组 length。
- 运行时缓存计数用 `safeObjectKeyCount()`，减少后台 trim 的全量 key 数组。

---

## 5. 对 GUAQ 的借鉴映射清单

| Mineradio 做法 | GUAQ 对应模块 | 借鉴点 |
|---|---|---|
| blob URL 保留集回收（v1.2.53） | `src/lib/mediaUrl.ts`、`electron/audioResolve.ts`、`electron/mediaProtocol.ts` | 本地文件 `createObjectURL` 必须成对 `revoke`，曲库 / 歌单替换算保留集 |
| SQLite trim + protectedKeys 播放保护集 | `electron/audioCache.ts`（完整性体检） | 缓存回收带"正在播放保护集"，防回收误删当前资源 |
| 封面 BLOB 落盘（省 1/3 磁盘） | 封面代理 / 缓存 | 大封面走 BLOB 而非 base64 文本 |
| 空闲释放 Canvas / RAF / timer / AudioContext | `src/hooks/usePulse.ts`、频谱 rAF、AnalyserNode | 空闲（文档隐藏 / 后台）时主动释放频谱绘制与音频图资源 |
| 单 RAF + 单 timer 所有者 | 频谱 / 光影 rAF 调度 | 前后台切换避免叠加绘制链 |
| 预分配 ctx 模块外、逐帧填字段 | 频谱 bands、colorEngine | 热路径避免每帧 new 对象 |
| GPU 守护三档 + 冷却回试 | 透明窗口 / 硬件加速 | 崩溃降级带冷却自动回试，不永久降档 |
| 切歌先出声再后台解析元数据 | `src/hooks/usePlayer.ts` + `transport.ts` | 取源 / 元数据解析不阻塞出声 |
| 范围读取批处理合并 + 768KiB 复用 Buffer | `audioResolve.ts` 下载落盘 | 大文件分块、合并在途请求、复用 Buffer 防峰值 |
| TypedArray subarray 零拷贝 Blob | 标签解析（APIC / PICTURE） | 构造封面 Blob 用 `subarray` 零拷贝 |
| 启动延迟重型 I/O 补水 | 启动恢复播放会话 | 先恢复播放再延迟补水封面 / 歌词 |
| 并发池 8 + 400 切批 + 令牌校验 | 取源编排 / 多源回退 | 导入 / 扫描用有上限并发池 + 批处理 + 令牌防旧任务污染 |
| 帧率自适应 30/24 空闲、限帧播放 | 频谱 / 粒子动画 | 后台 / 空闲降帧节能 |
| 整机备份排除可重生成缓存 | 缓存目录管理 | 备份 / 清理排除可重生成资产 |
| 更新安装包自动回收 | release 产物管理 | 旧安装包自动清理防堆积 |

---

## 6. 关键源文件索引（oirge/Mineradio）

| 文件 | 负责内容 |
|---|---|
| `desktop/local-library-store.js` | SQLite 曲库索引、trim 回收、nextSyncStamp 高水位、statement 缓存 |
| `desktop/mini-player-state-cache.js` | 迷你窗状态缓存、引用释放、主题变量清洗 |
| `desktop/gpu-guard.js` | GPU 档位降级 / 冷却回试 |
| `desktop/main.js` | 主进程窗口 / GPU 恢复 / 文件 stat / 本地代理 |
| `public/app.js` | 渲染层：idle 资源释放、RAF 调度、tick 自调度、批量渲染 |
| `public/desktop-lyrics.html` | 单 RAF + 单 timer 所有者、恢复预算 |
| `desktop/desktop-lyrics-recovery.js` | 桌面歌词窗口恢复与重载预算 |
| `.context/architecture/mineradio-player-performance-seams.md` | 性能接缝总纲（后台 / 批处理 / 节流 / 零拷贝） |
| `AGENTS.md` | 进程分工、缓存、后台任务、资源生命周期约束 |
| `CHANGELOG.md` | 各版本性能 / 内存 / 缓存优化记录 |
| `scripts/test-mini-player-memory.ps1` | 内存释放接缝 AST 门禁 |

---

## 7. 一句话总结

Mineradio 的内存 / 资源治理体系可以浓缩为四条铁律，建议 GUAQ 直接采纳为代码规范：

1. **任何 `createObjectURL` 都必须有配对 `revoke`，且整体替换数据时要算保留集。**
2. **空闲即释放**：Canvas backing store、RAF、定时器、AudioContext、显存图层在隐藏 / 后台时主动回收。
3. **缓存回收带"正在播放保护集"，容量上限写死，可重生成资产不进备份。**
4. **重活移出主线程**：切歌先出声再后台解析元数据、大文件分块 + 合并在途请求 + 零拷贝视图、并发池 + 批处理 + 令牌校验 + 节流限帧。
