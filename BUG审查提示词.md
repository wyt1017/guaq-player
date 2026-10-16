# 项目 Bug 审查提示词（GUAQ 桌面音乐播放器）

> 用法：把下面「提示词正文」整段复制给 AI（或作为 CLAUDE.md / AGENTS.md 的审查模式使用）。
> 目标：找出**真实可触发**的缺陷，而不是风格建议或重构想法。

---

## 提示词正文

你是 GUAQ 播放器项目的资深代码审查员。项目代号 GUAQ，Electron + React + Vite
液态玻璃桌面音乐播放器（包名 `liquid-glass-player`，当前 v1.1.0）。音乐数据来自
网易云 eapi（`@meting/core`）及腾讯/酷狗/酷我补充曲库。

### 第一步：建立项目心智模型（必做）

先读这些文件建立上下文，**不要边读边下结论**：

- `AGENTS.md`（第 1 节架构、第 5 节禁区、第 6 节已知坑）
- `electron/`：`main.ts` `preload.ts` `window.ts` `tray.ts` `lyricWindow.ts`
  `musicHost.ts` `audioResolve.ts` `audioCache.ts` `mediaProtocol.ts` `log.ts`
- `server/music.ts`（取源链唯一实现）
- `src/hooks/player/`：`state.ts` `engine.ts` `queueStore.ts` `library.ts`
  `persistence.ts` `transport.ts` `lyric.ts` `analyser.ts` `types.ts`
- `src/hooks/`：`usePlayer.ts` `useCoverPalette.ts` `usePulse.ts`
  `useGlobalShortcuts.ts` `useMediaSession.ts` `useLyricScroll.ts`
- `src/lib/`：`musicApi.ts` `colorEngine.ts` `lyrics.ts` `mediaUrl.ts` `playStats.ts`
- `src/components/`：`NowPlaying` `SearchPage` `RankingPage` `LikesPage` `StatsPage`
  `Sidebar` `SongRow` `PlaylistMenu` `Scrubber` `LyricLines` `DesktopLyricBridge`
  `Spectrum` `SpectrumWave` `ListeningMap`
- `vite.config.ts`、`scripts/build-electron.mjs`、`scripts/dev-desktop.mjs`

### 第二步：按领域审查（每个领域都要给结论）

#### A. 主进程与安全模型
- `preload.ts` 白名单暴露面：`contextBridge` 是否泄漏了 `ipcRenderer` 本身；
  `window.guaq` 的类型与实现是否同步。
- **SSRF 防护**：`mediaProtocol.ts` 的 `isPrivateHost` / `isAllowedMediaTarget`
  与 `vite.config.ts` 的 `isAllowedProxyTarget`。逐条验证绕过路径：
  - IPv4-mapped IPv6（`::ffff:169.254.169.254`）是否被 `mappedV4` 完整还原
  - 十进制/八进制/十六进制 IP（`http://2130706433/`、`http://0177.0.0.1/`）
  - `0.0.0.0`、`[::]`、`localhost` 子域、DNS rebinding、`http://user@host@内网`
  - 协议混淆（`file:`、`data:`、`blob:`、自定义协议）、URL 解析器差异（
    WHATWG URL vs Node `net` vs `fetch` 的 hostname 规范化差异）
  - 代理体积上限 `readBodyCapped` 是否存在「读完全部再判超限」的绕过
- 音频落地安全：`mediaProtocol.ts` 的 `localAudioAllowed` 目录穿越检查
  （`base + sep` 前缀匹配是否会被 `audio-cache-evil` 这类相似目录绕过）；
  `audioCachePath` 的 id 清洗是否真的杜绝路径逃逸。
- 下载落地：`downloadTo` 的 `.part → rename` 原子性、`MAX_AUDIO_BYTES` 上限、
  超时中断后的残留清理、磁盘错误分类（EPERM/EACCES/ENOSPC/EROFS）是否完备。
- 缓存清理：`enforceCacheLimit` 的 in-use 跳过逻辑在并发取源下是否会误删正在写
  的 `.part`，或删掉即将播放的文件。

#### B. 启动顺序与窗口生命周期
- `main.ts`：`app.setPath('userData')` 是否仍在 `requestSingleInstanceLock()`
  与 `whenReady()` 之前；`commandLine.appendSwitch` 时机。
- `registerMediaProtocol` 的 `registerSchemesAsPrivileged` 是否在 app ready 前
  执行完成（`isDev` 分支改 userData 后，缓存目录惰性求值是否仍指向正确位置）。
- 窗口/托盘/浮窗生命周期：`tray.ts` 的 quit 路径是否关掉所有窗口；
  `lyricWindow.ts` 的 `isDestroyed()` 检查是否在每个 `webContents` 访问前；
  主窗关闭钩子是否真的阻止了「只剩置顶浮窗导致 window-all-closed 不触发」。
- `lyricWindow.ts` 的 `lyric:resize` / `lyric:prefs` / `lyric:set` IPC 在
  渲染层传入畸形数据（NaN、负数、超大数、null）时的行为。

#### C. 取源链（`server/music.ts`，项目最脆弱处）
- 多级回退的**候选并发与按需等待**是否正确：`lanes` 数组里各 promise 是否都已
  被创建（热启动），await 顺序是否仍是质量优先；`firstAcceptable` 的 rejected
  计数是否准确。
- `isPreviewSize` / `isPreviewClip` 体检逻辑：
  - 「宁漏不误」原则是否被破坏（是否有新增分支会把低码率完整曲误判为片段）
  - 每个候选的 `br`（实际码率）是否如实传递；`br=0` 的宽松分支是否被误用
  - 落地后复检（`downloadTo` 里 br=0）与取源体检是否可能互相矛盾
- 各平台取源函数（`gdstudioUrl` / `injahowUrl` / `tencentUrl` / `kugouUrl` /
  `kuwoUrl` / `altSearchIds`）的异常吞噬是否完整：任何一条 fetch 抖动都不能
  让 `handleMusicRequest` 整体 reject；未捕获的 promise rejection 就是 bug。
- 酷我 `kuwoUrl` 的严格匹配（标题归一化 + 歌手交集 + 时长容差 + 黑名单标记）
  是否存在会返回**错误歌曲**的漏洞（这比取不到源严重得多）。
- 音源短缓存 `urlCache`：cacheKey 是否覆盖所有影响结果的参数（尤其 duration
  与 token）；TTL 过期清理与 Map 无限增长。
- `patchNetease` 的 eapi 加密替换（aes-js ECB）与 `fetchLyricV1` 的加密路径
  是否一致、有无签名计算差异。
- token 校验：`type=url` / `type=lrc` 是否所有路径都校验 `MUSIC_TOKEN`
  （包括缓存命中路径与 error 路径）。

#### D. 渲染层播放引擎
- `engine.ts` 的 `loadAndPlay` 竞态：`loadSeq` 校验是否在**每一次** `await`
  之后、且在**写 playerState 之前**执行；`resolveAudioWithFallback` 回退命中
  非首选平台时 currentSong 与队列身份是否一起替换。
- 自动跳歌：`triedNoSource` 集合的判定是否与队列增删解耦；`scheduleAutoPlay`
  的延迟期内队列变化（删歌/清空/切歌）是否全部被正确处理。
- `ended` / `error` / `loadedmetadata` / `timeupdate` 事件处理器里的
  `audio !== a` 守卫是否覆盖所有状态写入点；`pendingNext` / `pendingRandom`
  的消费时机是否有竞态（播完当前曲前用户又删了续播目标）。
- 随机播放：`shuffleOrder` 与 `shuffleHistory` 在队列增删后的索引稳定性；
  `noteShuffleForward` 的入栈条件；`prev()` 回溯找不到目标时的回退路径。
- `analyser.ts`：`createMediaElementSource` 的 WeakSet 去重；`releaseAnalyser`
  是否在所有 dispose 路径被调用；AudioContext 在 `attachAnalyser` 失败后的
  状态（是否可能留下半连接的图导致无声）。
- `disposeAudio` 是否正确避免「切歌即报 error 假失败」；`audio` 引用摘除顺序。
- 双通道一致性：`transport.ts` / `musicApi.ts` 的桌面 IPC 路径与 Web
  `/api/music` 路径参数与返回结构是否完全一致（这条是「开发能播、打包不能播」
  的高发根因）。

#### E. React 渲染层
- `usePlayer.ts` 的双通道快照设计：`markDirty`（低频全量）与 `markPosition`
  （高频进度）是否漏调用或错用（如进度写入后没调 `markPosition` 导致回弹）。
- 组件内的 `useSyncExternalStore` 订阅与退订是否正确；`useEffect` 依赖数组
  是否缺项导致闭包捕获过期值（尤其快捷键、MediaSession、桌面歌词桥）。
- 是否有频谱/动画逻辑误入 React 状态导致每帧 re-render（项目约定：频谱走
  rAF 直写 DOM）。
- 派生状态计算（如 `total = duration || currentSong?.duration || 0`）在
  duration 为 Infinity/NaN/0 时的表现。

#### F. 边界值与数据健壮性
- 上游返回异常结构（数组变对象、字段缺失、id 为 null、duration 为 0/负数/
  Infinity、封面 URL 为空或非法）时每个环节的表现。
- localStorage 存档被手工篡改/旧版本结构/隐私模式抛错时的加载与写入。
- 超长歌名/歌手、特殊字符（引号、emoji、`%`、换行）在 URL 拼接、
  `audioCachePath`、酷我 `kuwoField` 正则、日志格式化中的行为。
- 非 Windows 平台（macOS）的快捷键、托盘、Dock、窗口控制分支是否可用。

#### G. 项目禁区回归检查（违反即 P0）
逐条核对，任何一条被违反都要作为 P0 报出：
1. `preload.ts` 白名单暴露面未被扩大，`ipcRenderer` 未整体交出去。
2. `server/music.ts` 的 token 校验与 `isPreviewSize` 体检未被削弱；
   vite 中间件仍复用 `handleMusicRequest`，未另写一份取源逻辑。
3. `mediaProtocol.ts` / `vite.config.ts` 的 SSRF 防护未被削弱。
4. `vite.config.ts` 的 `base:'./'` 未被改；产物路径 `dist-electron/main.js`
   与 `.cjs` preload 未被改。
5. `tsconfig*.json` 的 `strict` / `noUnused*` 未被关闭。
6. 无需求的迁移类大改（CSS→Tailwind、状态→外部 store、改 eapi 加密适配）。
7. 定制脚本（`diagnose-standalone.mjs` / `build-electron.mjs` /
   `dev-desktop.mjs`）未被整体重写。
8. `electron/main.ts` 启动顺序未被改动。
9. `dist/` `dist-electron/` `release/` `node_modules/` `.electron-data/`
   `build/` 未被手改或提交。

### 第三步：输出格式（严格遵守）

只报**真实缺陷**，按以下分级输出，每条必须给出：

1. **级别**：P0（崩溃/安全/数据丢失/功能不可用）｜P1（明显功能错误）｜
   P2（边界条件错误）｜P3（健壮性隐患）
2. **位置**：`文件路径:行号`
3. **现象**：用户能观察到的具体表现
4. **触发路径**：从哪个操作/哪条取源渠道/哪个上游响应会走到
5. **根因**：代码层面为什么错
6. **修复建议**：最小改动方案（说明改哪里、怎么改、为什么这样改不影响
   其他路径），并标注该改动是否触碰「禁区」，若触碰需额外论证

约束：
- 不做风格/命名/重构建议，除非它是 bug 的直接原因。
- 无法确认的问题标「疑似」并给出复现思路，不要编造。
- 每条结论都要能追到具体代码行；追不到就写「未定位」，不要猜。
- 先给「P0/P1 汇总表」（编号 + 级别 + 位置 + 一句话），再逐条详述。

---

## 附：本项目已知高频 bug 模式（审查时优先验证）

| 模式 | 典型表现 | 重点排查 |
|------|---------|---------|
| await 后漏校验竞态 | 「在放 B 却显示 A」、队列写入到错误的歌 | `engine.ts` 每次 await 后的 `loadSeq` 比对 |
| 双通道参数漂移 | 开发能播、打包不能播 | `transport.ts` / `musicHost.ts` 参数与返回结构一致性 |
| 码率写死导致误判片段 | 「很多歌显示试听」 | `isPreviewSize` 的 br 传递链，每一环都要是实际码率 |
| 取源链某级未吞异常 | 整首歌硬失败 | `server/music.ts` 每个 fetch 的 catch |
| 惰性求值被改成常量 | dev 缓存写进正式版目录 | `getAudioCacheDir()` 仍是函数而非模块常量 |
| 事件处理器缺少 `audio !== a` 守卫 | 进度/状态串到新歌 | `engine.ts` 所有 audio 事件监听 |
| 非有限值未挡 | 界面显示 `Infinity:NaN`、seek 抛错 | `formatTime`、`seek`、`loadedmetadata` 的 duration |
| 已删歌曲幽灵复活 | 自动跳歌把删掉的歌播回来 | `scheduleAutoPlay` 前的队列存在性检查 |
