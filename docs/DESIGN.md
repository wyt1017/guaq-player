# GUAQ · 桌面音乐播放器 — 技术方案（历史归档）

> 状态：**历史设计稿（已实现，归档）**
> 说明：本文记录 2026-10-05 的设计方向与视觉语言，不再代表当前实现细节。
> 当前功能、命令与目录见根目录 `README.md`，权威架构与禁区见 `AGENTS.md`，变更记录见 `docs/实施记录.md` / `docs/版本号.md`。

---

## 1. 需求背景

原音乐播放器是「瓜崎工具」90+ 工具站里的一个网页页面（[MusicPlayer.tsx](../瓜崎工具/src/pages/tools/MusicPlayer.tsx)），
界面平平无奇。用户希望做一个**有年轻人审美风格**的播放器。

经过多轮澄清后，方向确认如下：

| 维度 | 结论 |
|------|------|
| 运行形态 | **Electron 桌面应用**（非网页 / 非移动端） |
| 改动位置 | 在空的 `播放器/` 目录**新建独立项目**（不动瓜崎工具站点） |
| 视觉风格 | **液态玻璃（Liquid Glass）通透感**，沿用 |
| 功能范围 | 只做播放 + 发现（搜索 + 队列），列表保持生态克制的玻璃列表 |
| 桌面专属能力 | 播放历史与收藏持久化、系统媒体控制、键盘快捷键 |

### 1.1 用户偏好的桌面能力（明确勾选）
- 播放历史与收藏持久化 ✅
- 系统媒体控制（Media Session）✅
- 键盘快捷键 ✅

### 1.2 待用户确认的布局（我倾向的方案）
- **左导航 + 主播放区**两栏结构，左栏常驻队列 / 搜索结果，右栏主播放区。
- 播放页内**左封面唱片、右歌词 + 控制台**。
- 详情见第 4 节。

---

## 2. 视觉设计方向（液态玻璃）

**核心洞察：年轻人审美 ≠ 更花，而是更通透。** 参考文献（2026 主流）：Apple Music 7.0、
QQ 音乐鸿蒙「Air 空气设计」、Dribbble 高赞作品，均采用同一套语言。

### 2.1 玻璃质感三层结构
1. **模糊背层**：`backdrop-filter: blur(28px) saturate(180%)`，制造磨砂通透感。
2. **顶部内高光描边**：`mask-composite: exclude` 抠一圈上缘受光线。
3. **底部折射亮边**：边缘 `inset` 内阴影模拟光线折射。

### 2.2 随歌流动的光影（封面取色驱动）
- 封面视频取色 → 输出 4 组 `--guaq-*` 变量（primary / secondary / accent / base）注入 `:root`。
- 三团径向渐变 `.blob`（blur 70px）以不同速度漂移，颜色直接引用 `--guaq-*`。
- 使用 `@property` 注册 `--guaq-*` 为真实 `<color>`，实现**换封面时的色彩渐变过渡**而非瞬切。
- SVG `feTurbulence` 噪点消除大面积渐变的色带（banding）。

### 2.3 视觉产出文件
- `src/styles/index.css` — 视觉系统骨架（令牌 + 玻璃 + 光影层 + 动效）**已写完**。
- `src/lib/colorEngine.ts` — 封面取色引擎**已写完**（24×24 离屏 canvas、按亮度分桶聚类、@property 注册）。

---

## 3. 技术栈

| 层 | 选型 |
|----|------|
| 桌面框架 | Electron 33（已安装，含 electron-builder 25 / @electron-toolkit 系列） |
| 包管理 | npm 11 |
| 构建 | Vite 6.3.5（渲染层） |
| UI | React 18 + TypeScript 5.8（strict） |
| 图标 | lucide-react |
| 样式 | 纯 CSS（无 Tailwind，区别于原站） |
| 音乐 API | `@meting/core` + `aes-js`（网易云 eapi 加密） |

### 3.1 目录结构（目标）
```
播放器/
├─ electron/            # 主进程 + preload（桌面壳）
│  ├─ main.ts           # 窗口生命周期 + 音乐 API 宿主(ICP)
│  └─ preload.ts        # contextBridge 暴露安全 API
├─ server/music.ts      # 音乐接口：eapi + 多级中继回退（已写）
├─ public/              # 字体(dm-sans/syne) + 静态资源
├─ src/
│  ├─ hooks/usePlayer.ts     # 播放核心（已写，含 AnalyserNode 频谱）
│  ├─ lib/color.ts           # 封面取色（已写）
│  ├─ styles/index.css       # 液态玻璃视觉系统（已写）
│  ├─ components/            # 唱片/歌词/进度条/搜索/队列/迷你播放条
│  ├─ pages/                 # 播放页 NowPlaying / 发现页 Discover
│  ├─ shell/TitleBar.tsx     # 自定义沉浸式标题栏（窗口拖拽 + 控制）
│  └─ main.tsx               # 入口
├─ index.html
├─ vite.config.ts
└─ package.json
```

---

## 4. 桌面端布局

### 4.1 窗口
- 常用尺寸 1440×940，最小 **1080×700**。
- `titleBarStyle: hidden` + `titleBarOverlay`，渲染层自绘沉浸式标题栏（窗口拖拽 + 最小化/还原/关闭）。
- `window-all-closed` / `activate` 事件正确处理平台生命周期。

### 4.2 两栏布局（候选，待用户确认）
```
┌───────────────────────────────┬────────────────────────────┐
│     沉浸式标题栏（自绘，拖拽区）         │
├───────────────────────────────┼────────────────────────────┤
│ 左栏 · 收藏/历史/队列         │  右栏 · 主播放区             │
│ ┌─────────────────────────┐  │  ┌─────────────────────────┐ │
│ │ 顶部页签(发现/收藏/历史)  │ │  │ 播放页  或  发现(搜索)   │ │
│ ├─────────────────────────┼─ │  ├────────────────────────── │
│ │ 搜索框                    │  │  │ 左: 唱片 + 频谱      右:  │
│ │ 搜索结果/队列列表（列表保持现状风格）│  │    歌词 + 控制台     │
│ │                          │  │  └─────────────────────────┘ │
│ └─────────────────────────┘ │  └────────────────────────────┘
└───────────────────────────────┴────────────────────────────┘
```

### 4.3 播放页（右栏内部）
- 左：大唱片（旋转）＋ 频谱律动条（`readEnergy()` rAF 轮询，不走 React 状态）。
- 右：居中聚焦歌词（自动滚动 + 点击 seek）+ 进度条 + 控制区（播放/上/下/模式/音量）。

---

## 5. 桌面专属能力实现方案

### 5.1 键盘快捷键
- `Space` 播放/暂停、`←/→` 快退/快进、`↑/↓` 音量、`Esc` 关闭搜索窗口。
- 仅当窗口聚焦且焦点不在输入框内时生效。
- 渲染层监听 `keydown` → 调用 `usePlayer` 的动作。用 `@electron-toolkit/utils.optimizer` 做开发期窗口快捷键辅助。

### 5.2 系统媒体控制（Media Session API）
- 渲染进程 `navigator.mediaSession.metadata = new MediaMetadata({ title, artist, artwork })`。
- `setActionHandler('play'|'pause'|'next'|'previous')` 对接播放核心。
- 媒体壳可让 Win11 媒体浮窗显示封面与可点击控制；主基类不通音频则仍可控制。

### 5.3 播放历史与收藏持久化
- 方案：**渲染层 `localStorage`**，通过 **preload 暴露的 IPC** 与主进程 `electron-store`（或原生 JSON 落盘）同时维护。
- 数据模型：
  ```ts
  type Song = { id:number; name:string; artists:string; duration?:number; cover?:string }
  interface HistoryEntry { song:Song; lastPlayed:number }
  interface Library { favorites: Song[]; history: History[] } // 收藏最多 N、历史最多 N 去重
  ```
- 提供 IPC：`favorites:get/add/remove`、`history:get/record/clear`。
- `usePlayer.ts` 中 `addToQueue / loadAndPlay` 时触发 `history:record`，点赞按钮触发 `favorites:add/remove`。

### 5.4 音乐 API 宿主（重要）
- **接口不放在 vite 中间件**，而是主进程直接 `import { handleMusicRequest }`。
- 渲染进程通过 IPC `ipcRenderer.invoke('music:request', params)` 调用。
- 这样 **dev（连 vite dev）与打包（loadFile 静态）走同一代码路径**，避免「开发能播、打包不能播」。

---

## 6. 音频与频谱（已实现）

- `AudioContext` + `AnalyserNode` + `createMediaElementSource( a )` 真实频谱，`fftSize=128`，`smoothing=0.82`。
- **坑**：对同一 `<audio>` 元素多次调 `createMediaElementSource` 会抛错 → 用 `WeakSet` 去重。
- 低频段（0~11 bin）能量 `Math.min(1, sum/n/190)` → `readEnergy(): number`。
- 频谱在 `requestAnimationFrame` 里**直接写 DOM style**，不进入 React 状态（避免每帧 re-render）。
- `--guaq-pulse`（energy）驱动光影层与唱片呼吸（已在 CSS 接入）。

## 7. 取源多级回退（已实现）
官方 eapi（数据中心被档）→ gdstudio 中继 → injahow 中继（302 拿 Location）→ 酷我以歌搜歌（HEAD 校验 <600KB 试听）。
- 音源短缓存：进程内 `Map` + TTL（缓存成功不产生新请求）。
- 自动切歌延迟 2.6s + `autoSkipCount` 防无限递归。

---

## 8. 里程碑（执行顺序）

| # | 任务 | 状态 |
|---|------|------|
| 1 | 骨架 / CSS 视觉系统 / 取色引擎 / 播放核心 hook | ✅ 已完成（文件见第 3 节） |
| 2 | 改造成 Electron：主进程 + preload + 自定义标题栏 | ⏳ 当前 |
| 3 | 桌面能力：快捷键 / 系统媒体控制 / 收藏与历史持久化 | ⬜ 待做 |
| 4 | 桌面布局样式（自定义标题栏 + 左侧队列栏 + 右侧主播放区） | ⬜ 待做 |
| 5 | React 组件层（唱片/列表/歌词/进度条/控制台/页面） | ⬜ 待做 |
| 6 | 类型检查 + Electron 实际启动验证播放 | ⬜ 待做 |

---

## 9. 待用户最终确认
1. 两栏（左队列栏 + 右主播放区）结构 OK？
2. 播放页内：左唱片 + 右歌词/控制 是否 OK？
3. 收藏/历史用的方案（localStorage + 主进程落盘）是否可接受，还是要电启动店直接连某个后端存储？