# GUAQ · 液态玻璃桌面音乐播放器

> 当前版本：**1.13.0**（2026-11-30）
> 技术栈：Electron 33 + React 18 + Vite 6 + TypeScript（strict）+ 纯 CSS
> 包名：`liquid-glass-player`

GUAQ 是一个以「液态玻璃」为视觉语言的桌面音乐播放器：搜索与发现、队列播放、收藏歌单、每日推荐、听歌统计、音效与空间音频、桌面歌词与迷你任务栏，均在一套 Electron 壳内完成。音乐数据来自网易云（`@meting/core` eapi）与腾讯 / 酷狗补充源，并以酷我 / B 站跨源兜底；桌面端取源后落本地缓存，再通过 `guaq-media` 协议交给播放器。

---

## 功能一览

### 发现
- **三平台搜索**：网易云 / QQ / 酷狗合并搜索，结果按平台交错排列；带搜索历史、结果计数、加载骨架、失败重试与空态动作。
- **排行榜**：记住上次查看的榜单；目录加载后校验并拉歌，失败可重试。
- **每日推荐**：本地听歌画像 + 相似曲风 + 榜单探索，按天缓存；支持「换一批」，并在召回层换血而不是只洗牌。

### 播放
- **双 deck 播放引擎**：顺序播放 / 列表循环 / 单曲循环 / 随机；下一首预取与无缝接管；失败自动跳过，也可手动「重试本曲 / 下一首」。
- **队列拖拽**：拖拽与 `Alt+Shift+↑/↓` 键盘排序；按「平台:id」复合主键移动，随机模式重映射洗牌序，多选时禁用拖拽。
- **高品质热切换**：高品质 / 无损档首次播放先用标准档出声，目标档后台落盘完成后，在同一首歌的实时进度上切到高品质（切点有约 80ms 极短音量下沉）；不设关闭开关，失败静默保持标准档。
- **播放状态**：全局组合快捷键（单键仅 Esc）、Media Session、进度拖拽、音量、桌面歌词。

### 管理与数据
- **收藏 / 自建歌单**：收藏即「我的收藏」默认歌单；支持新建、重命名、删除、添加到歌单、行内移除。
- **听歌统计**：今日 / 累计 KPI、趋势、24 小时分布、今日焦点、收听地图、歌手榜；本地缓存占用与一键释放。
- **账号与云同步**：启动登录门禁；听歌时长按日聚合上报；收藏、歌单、偏好可备份 / 恢复；本地数据按账号分仓。
- **本地优先**：队列、收藏、歌单、统计、偏好均落本地；云端只做备份，不覆盖本机已有内容。

### 桌面与视听
- **统一 UI**：七页共用同一套页面头、按钮、空态、提示条与结构令牌（间距 / 圆角 / 字号 / 控件高度 / z-index），旧页面通过兼容层逐步收口。
- **液态玻璃视觉**：封面取色驱动 `--guaq-*` 变量，玻璃模糊、折射高光、流动光影。
- **音效链**：10 段 EQ、超重低音、合成混响、HRTF 空间音频；关闭音效走真旁路。
- **粒子空间**：WebGL2 封面点云 + 星空 + 音频驱动，支持降帧与 reduced-motion。
- **桌面能力**：系统托盘、桌面歌词浮窗、Windows 迷你任务栏（停靠在任务栏空白格，支持吸附与左右侧偏好）、标题栏窗口控制、自定义背景导入。
- **统一设置页**：播放相关 / 声音效果 / 外观 / 桌面歌词 / 快捷键 / 账号与数据 / 关于，七个分区集中管理，替代原先散落的弹层入口。
- **歌词**：逐字 / 行级歌词、译文、桌面歌词样式设置。

---

## 快速开始

要求：Node 20+、npm 10+（Electron 33 / Vite 6）。

```bash
npm install

# Web 预览（仅渲染层，含 /api/music、/api/audio 中间件）
npm run dev
# http://localhost:5180

# 完整桌面端（构建主进程 + 启动 Electron）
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
| `npm run check` | 两套 tsconfig 类型检查（渲染层 + 主进程/server） |
| `npm run lint` | ESLint（src / electron / server / scripts） |
| `npm run build` | 渲染层 + 主进程构建 |
| `npm run dist` | electron-builder 打包 |
| `npm run diagnose` | 取源 / 试听 / 回退诊断 |
| `npm run play:verify` | 双 deck 并发时序（含高品质热切专项） |
| `npm run hq:verify` | `audio:hq-ready` 发送条件（零网络、假上游） |
| `npm run fx:verify` | 音效链离线指标（EQ / 混响 / limiter / 空间 / 旁路） |
| `npm run queue:verify` | 队列排序纯函数回归 |
| `npm run spectrum:verify` | 频谱频段映射回归 |
| `npm run stats:verify` | 听歌统计存档回归 |
| `npm run daily:verify` | 每日推荐纯函数回归 |
| `npm run daily:e2e` | 每日推荐端到端演练（走真实上游，看各通道产出） |
| `npm run alt:smoke` | 同名重搜版本甄别（防伴奏/翻唱） |
| `npm run resolve:verify` | 取源回退链离线回归（eapi 兜底 / 5xx 重试 / 延迟重试并行） |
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
| `docs/音源兜底方案调研.md` | B 站 / 酷我 lane 与回退原则 | 调研归档（酷我 / B 站已落地，v1.13.0） |
| `docs/粒子空间方案.md` | 粒子空间的设计、着色器与实测参数 | 已实现（历史归档） |
| `docs/PLAN.md` | 从零建项时的实施方案 | 历史归档 |
| `docs/DESIGN.md` | 早期视觉与技术设计稿 | 历史归档 |
| `docs/修复方案.md` | 2026-06 缺陷修复清单 | 历史归档 |
| `docs/启发方案.md` | Folia / Mineradio 启发 | 调研归档 |

---

## 当前边界与已知限制

- **高品质热切换**：自动化覆盖同曲同进度、暂停态、身份不匹配、临近结尾、切歌后迟到事件；真实桌面端的切点听感（爆音 / 音量台阶）仍需耳机验收。
- **本地音乐库**：尚未实现；调研建议为单目录 + 500 首以内 MVP（见 `docs/GitHub功能扩充调研.md`）。
- **声音分轨**：方案已定稿但未开始实现（见 `docs/声音分轨方案.md`）。
- **取源**：酷我 / B 站跨源兜底已接入（v1.13.0）；B 站音轨尚未做真机播放验收，且默认不新增其他灰色音源。
- **云同步**：云端环境通过 `.env.local` 配置（默认环境已内置）；未登录时本地功能可用，但不上报、不备份。
- **Web 预览**：不含桌面壳能力，账号安全存储、本地缓存协议、托盘 / 歌词浮窗 / 迷你任务栏不可用。

---

## 版本规则

见 `docs/版本号.md`：Major = 不兼容变更，Minor = 向下兼容新功能，Patch = 修复。每次改动在版本文件中用一句话写清「改了什么 / 优化了什么」。
