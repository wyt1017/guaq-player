# GUAQ · 液态玻璃桌面音乐播放器

> 当前版本：**1.15.3**（2026-12-20）
> 技术栈：Electron 33 + React 18 + Vite 6 + TypeScript（strict）+ 纯 CSS
> 包名：`liquid-glass-player`

GUAQ 是一个以「液态玻璃」为视觉语言的桌面音乐播放器：搜索与发现、队列播放、收藏歌单、每日推荐、听歌统计、音效与空间音频、桌面歌词与迷你任务栏，均在一套 Electron 壳内完成。音乐数据来自网易云（`@meting/core` eapi）与腾讯 / 酷狗补充源，并以酷我跨源兜底（B 站源因常命中翻唱 / 现场已禁用）；桌面端取源后落本地缓存，再通过 `guaq-media` 协议交给播放器。

---

## 功能一览

### 发现
- **三平台搜索**：网易云 / QQ / 酷狗合并搜索，结果按平台交错排列；带搜索历史、结果计数、加载骨架、失败重试与空态动作。
- **排行榜**：记住上次查看的榜单；目录加载后校验并拉歌，失败可重试。
- **每日推荐**：本地听歌画像 + 相似曲风 + 榜单探索 + 匿名新歌信号，按天缓存且每天只生成一批（不提供「换一批」）；候选统一打分并分档洗牌，坏通道自动降权，排除最近 3 天已推曲目，召回全空时复用上次成功批次。顶部只保留日期块 + 今日文案 + 今日已生成状态（不再展示画像摘要标签），歌曲行保留轻量来源标签（熟悉 / 相似 / 曲风 / 探索）。

### 播放
- **双 deck 播放引擎**：顺序播放 / 列表循环 / 单曲循环 / 随机；下一首预取与无缝接管；失败自动跳过，也可手动「重试本曲 / 下一首」。
- **队列拖拽**：拖拽与 `Alt+Shift+↑/↓` 键盘排序；按「平台:id」复合主键移动，随机模式重映射洗牌序，多选时禁用拖拽。搜索 / 排行 / 日推 / 收藏歌曲行只提供「下一首播放」入口，插到当前曲之后。
- **高品质热切换**：高品质 / 无损档首次播放先用标准档出声，目标档后台落盘完成后，在同一首歌的实时进度上切到高品质（切点有约 80ms 极短音量下沉）；不设关闭开关，失败静默保持标准档。
- **播放状态**：全局组合快捷键（单键仅 Esc）、Media Session、底部播放条顶沿进度条、音量、桌面歌词开关。

### 管理与数据
- **收藏 / 自建歌单**：收藏即「我的收藏」默认歌单；支持新建、重命名、删除、添加到歌单、下一首播放。我的收藏用 ♥ 一键取消收藏（不放垃圾桶），自建歌单可「从歌单移除」并弹窗确认；批量模式支持全选、添加到播放队列、归类到其他歌单与批量删除，重复歌曲自动去重。
- **听歌统计**：今日 / 累计 / 连续收听 / 日均 KPI、本周 / 最近 14 天 / 一天中时段趋势、收听之最、最常听歌手、今日焦点、今日热门 / 总榜 / 收听地图；本地缓存占用与一键释放。落盘有生命周期兜底（`pagehide` / `beforeunload` / 切后台 / 30 秒周期自动结算，解析失败先备份 `<key>.corrupt` 再兜底），退出或切页不丢收听秒数；曲风分布卡已移除。
- **账号与云同步**：启动登录门禁；听歌时长按日聚合、按 7 天窗口批量上报（首次补 180 天历史，可手动立即同步），退出前自动同步；收藏、歌单、偏好可备份 / 恢复；本地数据按账号分仓。
- **本地优先**：队列、收藏、歌单、统计、偏好均落本地；云端只做备份，不覆盖本机已有内容。

### 桌面与视听
- **统一 UI（v2 外壳）**：左导航（232 → 200 → 72px）+ 主内容区 + 底部 84px 玻璃播放条（横跨左导航下方通栏）；七页共用同一套页面头、按钮、空态、提示条与结构令牌（间距 / 圆角 / 字号 / 控件高度 / z-index），断点收敛 1460 / 1180 / 1024，整页不滚动（只有列表 / 设置内容内部滚动）。播放条顺序：顶沿全宽进度条；左=封面 / 歌名 / 收藏；中=上一曲 / 播放暂停 / 下一曲；右=播放模式 / 桌面歌词 / 播放队列（再点一次回正在播放）/ 静音 / 音量 / 全屏。
- **液态玻璃视觉**：封面取色驱动 `--guaq-*` 变量，玻璃模糊、折射高光、流动光影。
- **音效链**：10 段 EQ、超重低音、合成混响、HRTF 空间音频；关闭音效走真旁路。
- **粒子空间**：WebGL2 封面点云 + 星空 + 音频驱动，支持降帧与 reduced-motion。
- **桌面能力**：系统托盘、桌面歌词浮窗（底部播放条 `Captions` 按钮 / `Ctrl+Shift+L` 开关，关闭即销毁）、Windows 迷你任务栏（停靠在任务栏空白格，支持吸附与左右侧偏好）、桌面端顶部标题条右上角窗口控件（网页端不渲染）、自定义背景导入。
- **统一设置页**：播放（含桌面歌词样式与校准）/ 外观 / 音频 / 快捷键 / 账号与数据，五个分区集中管理，替代原先散落的弹层入口。
- **歌词**：逐字 / 行级歌词、译文；正在播放页歌词面板完全透明（无背景 / 无模糊 / 无边框）、无「歌词」标题与空态提示、文本居中、当前行大字号；桌面歌词样式设置与校准在设置页「播放 → 桌面歌词」。

---

## 快速开始

要求：Node 20+、npm 10+（Electron 33 / Vite 6）。

```bash
npm install

# Web 预览（仅渲染层，含 /api/music、/api/audio 中间件）
npm run dev
# http://localhost:5180

# 完整桌面端（构建渲染层与主进程 + 启动 Electron；桌面端加载 dist，不构建就是旧界面）
npm run dev:desktop

# 生产构建
npm run build
```

> Web 预览用于界面与取源调试；本地缓存协议、托盘、桌面歌词、迷你任务栏、账号安全存储等桌面能力需 `npm run dev:desktop`。

---

## 配置说明

### 1. 云同步（可选）

桌面端的账号 / 云同步走云开发，**默认无需任何本地配置**：内置环境 ID 写在 `electron/cloudClient.ts` 的
`CLOUD_ENV`（是环境标识符，不是密钥，因此可以入库）。要指向自己的环境时用环境变量覆盖：

| 变量 | 作用 | 说明 |
|---|---|---|
| `GUAQ_CLOUD_ENV` | 覆盖云开发环境 ID | 启动前设置即可，`dev:desktop` 会继承 |

本机维护脚本（`npm run db:check`、`scripts/cloud-probe.mjs`、`scripts/cloud-auth-test.mjs`）需要服务端密钥，
放在项目根的 `.env.local`（已被 `.gitignore` 的 `*.local` 忽略，**绝不可入库**）：

```bash
# .env.local —— 复制 .env.example 后填真实值
CLOUDBASE_ENV_ID=你的环境ID      # 控制台「环境概览」里的那串，不是资源 ID
CLOUDBASE_API_KEY=你的API密钥
```

> `CLOUDBASE_API_KEY` 是能**绕过全部数据权限校验**的服务端最高权限凭据，只允许存在于本机脚本；
> 客户端只持有用户自己的 access_token，能否读数据由数据库 RLS 决定。
> 仓库只提供 `.env.example` 模板，不含任何真实值。

### 2. 运行时开关

| 变量 | 默认 | 作用 |
|---|---|---|
| `GUAQ_LOG` | 开启 | 设为 `0` 关闭主进程 `[dbg]` 日志 |
| `GUAQ_NO_SANDBOX` | 关闭 | 设为 `1` 时 `dev:desktop` 以 `--no-sandbox` 启动（受限环境 / 沙箱初始化失败时用） |

### 3. 内置背景素材（不在仓库内）

`public/bg-presets/`（Web 端）与 `electron/assets/bg-presets/`（桌面端）的预设视频/图片体积大且含第三方版权素材，
**新增素材不随仓库分发**（见 `.gitignore`）。仓库内只保留早期入库的 5 个预设：
`preset-gojo / preset-silhouette / preset-moonlit / preset-genshin / preset-gloom`。

其余 5 个（`preset-city.mp4`、`preset-halo.mp4`、`preset-headphone.jpg`、`preset-portrait.jpg`、`preset-storm.jpg`）
需自行准备，按同名放到两个目录下即可；文件名必须与 `src/lib/bgPresets.ts` 和 `electron/background.ts` 的清单一致。
缺素材只影响「设置 → 外观 → 内置背景」的预览，不影响构建、取源与播放。

---

## 常用命令

| 命令 | 作用 |
|---|---|
| `npm run check` | 两套 tsconfig 类型检查（渲染层 + 主进程/server）+ CSS 令牌自检（token-verify） |
| `npm run lint` | ESLint（src / electron / server / scripts） |
| `npm run format:check` | Prettier 格式检查（`*.md` 不在检查范围） |
| `npm run build` | 渲染层 + 主进程构建 |
| `npm run dist` | electron-builder 打包 |
| `npm run diagnose` | 取源 / 试听 / 回退诊断 |
| `npm run play:verify` | 双 deck 并发时序（含高品质热切专项） |
| `npm run hq:verify` | `audio:hq-ready` 发送条件（零网络、假上游） |
| `npm run fx:verify` | 音效链离线指标（EQ / 混响 / limiter / 空间 / 旁路） |
| `npm run queue:verify` | 队列排序纯函数回归 |
| `npm run spectrum:verify` | 频谱频段映射回归 |
| `npm run stats:verify` | 听歌统计存档回归（46 项，含落盘 flush / 后台节流 / 损坏备份） |
| `npm run daily:verify` | 每日推荐纯函数回归 |
| `npm run daily:e2e` | 每日推荐端到端演练（走真实上游，看各通道产出） |
| `npm run sync:verify` | 云端上报节流回归（7 天窗口 / 首次历史 / 成本推演，零网络） |
| `npm run alt:smoke` | 同名重搜版本甄别（防伴奏/翻唱） |
| `npm run resolve:verify` | 取源回退链离线回归（eapi 兜底 / 5xx 重试 / 延迟重试并行） |
| `npm run lyric:verify` | 按歌曲歌词校准回归（本曲优先 / 回退全局 / 持久化） |
| `npm run cache:verify` | 本地音频缓存 / 协议白名单 / 下载出口 SSRF 复检回归 |
| `npm run sleep:verify` | 睡眠定时渐降 / 到点暂停 / 恢复原音量回归 |
| `npm run crossfade:verify` | 歌曲间淡入淡出时序回归 |
| `npm run rescue:verify` / `rescue:budget` | 跨平台救援匹配（真实上游）/ 取源预算与预热时序（零网络） |
| `npm run shortcuts:verify` | 快捷键真源 / 焦点让位 / 设置页同源回归 |
| `npm run search:filter` / `search:dedupe` / `search:verify` | 搜索相关性过滤 / 去重与排序（原版与 DJ 版各自成行、伴奏行隐藏、歌手命中搜索词的行置顶） / 「没找到不硬凑」回归 |
| `npm run mini:verify` | 迷你任务栏几何与跨文件契约回归 |
| `npm run update:verify` | 版本更新清单校验（加 `--remote` 可校验线上 version.json） |
| `npm run release:version` | 生成 `deploy/site/public/version.json` 发版清单 |
| `npm run db:check` | 云后台只读体检 |
| `npm run migrate:verify` | 本地数据按账号分仓迁移自检 |

改动前先读 `AGENTS.md` 第 1 / 5 节；音频、取源、preload、账号相关改动都有对应的回归命令。

---

## 项目结构

```
播放器/
├─ electron/        Electron 主进程 + preload（窗口、托盘、歌词窗、云同步、取源、缓存、协议）
├─ server/          music.ts：唯一取源实现，被主进程与 vite 中间件共用
├─ src/             React 渲染层（components / hooks / lib / styles）
├─ scripts/         构建、开发、诊断与回归脚本
├─ docs/            设计、方案、审查、实施记录（见下方文档地图）
├─ public/          字体与静态资源
├─ tools/           用户数据备份/恢复与诊断工具
├─ AGENTS.md        权威架构、命令、规范与禁区
├─ CLAUDE.md        Claude 专用执行偏好（指向 AGENTS）
└─ README.md        本文件
```

关键边界：

- 取源只有 `server/music.ts` 的 `handleMusicRequest` 一条路径；桌面端不给 `<audio>` 裸直链。
- preload 只通过 `contextBridge` 暴露白名单方法，绝不整体暴露 `ipcRenderer`。
- 播放引擎同一时刻只允许一个 deck 出声；频谱与音效链有独立回归脚本。

---

## 文档地图

| 文档 | 用途 | 状态 |
|---|---|---|
| `AGENTS.md` | 权威架构、命令、规范、禁区、调试 | **当前** |
| `docs/版本号.md` | 版本规则与变更记录 | **当前** |
| `docs/实施记录.md` | 按轮次记录改了什么、怎么验证 | **当前** |
| `docs/立项评审-引擎-preload-取源.md` | 引擎 / preload / 取源立项与验收口径 | **当前（A 已实现）** |
| `docs/日推两项改造方案.md` | 日推可播性与种子治理（M1/M2/M3 均已实施） | **当前** |
| `docs/UX体验审查报告-v1.8.0.md` | v1.8.0 的 UX 审查取证与结论 | 历史审查（修复见实施记录） |
| `docs/账号与云同步方案.md` | 云同步早期方案与最终实现差异 | 历史方案（未采用部分已标注） |
| `docs/声音分轨方案.md` | 本地两轨分轨方案（D1–D11） | 已定稿、未实现 |
| `docs/GitHub功能扩充调研.md` | AutoEq / LRCLIB / 本地音乐库调研 | 调研 |
| `docs/音源兜底方案调研.md` | B 站 / 酷我 lane 与回退原则 | 调研归档（酷我已落地；B 站 v1.14.0 已禁用） |
| `docs/粒子空间方案.md` | 粒子空间的设计、着色器与实测参数 | 已实现（历史归档） |
| `docs/PLAN.md` | 从零建项时的实施方案 | 历史归档 |
| `docs/DESIGN.md` | 早期视觉与技术设计稿 | 历史归档 |
| `docs/修复方案.md` | 2026-06 缺陷修复清单 | 历史归档 |
| `docs/UI重构-AI提示词.md` | v2 UI 重构执行提示词（已实施；文首列出与实现的偏差） | 已实施（历史提示词） |
| `docs/UI重构原型-v2.html` | v2 UI 视觉原型（左导航 + 主区 + 底部播放条） | 视觉参考（不进构建） |
| `docs/启发方案.md` | Folia / Mineradio 启发 | 调研归档 |

---

## 当前边界与已知限制

- **高品质热切换**：自动化覆盖同曲同进度、暂停态、身份不匹配、临近结尾、切歌后迟到事件；真实桌面端的切点听感（爆音 / 音量台阶）仍需耳机验收。
- **本地音乐库**：尚未实现；调研建议为单目录 + 500 首以内 MVP（见 `docs/GitHub功能扩充调研.md`）。
- **声音分轨**：方案已定稿但未开始实现（见 `docs/声音分轨方案.md`）。
- **取源**：酷我跨源兜底现役；B 站源因常把翻唱 / 现场当原唱，v1.14.0 起整体禁用（实现保留未启用），默认也不新增其他灰色音源。
- **云同步**：云端环境通过 `.env.local` 配置（默认环境已内置）；自动上报最快 7 天一次，后台数据最多滞后 7 天；未登录时本地功能可用，但不上报、不备份。
- **Web 预览**：不含桌面壳能力，账号安全存储、本地缓存协议、托盘 / 歌词浮窗 / 迷你任务栏不可用。
- **桌面端 UI 生效**：Electron 只加载构建产物 `dist/index.html`（仅显式设 `VITE_DEV_SERVER_URL` 才连 dev server）。改渲染层后必须重新构建：`npm run dev:desktop` 已内置 `npm run build`；只跑 `npm run dev` 刷新网页端不会更新桌面界面。
- **听歌统计**：`guaq.stats` 只剥冗余、不删记录；本地解析失败先备份 `<key>.corrupt`，配额不足时暂存内存并重试，不会用空壳覆盖旧存档。统计页不再展示曲风分布。

---

## 版本规则

见 `docs/版本号.md`：Major = 不兼容变更，Minor = 向下兼容新功能，Patch = 修复。每次改动在版本文件中用一句话写清「改了什么 / 优化了什么」。
