# UI 统一与快捷键改造规划

> 范围：渲染层视觉/交互一致性与全局快捷键。
> **状态：2026-11-29 已按本文件实施完成（v1.12.0）**，实际结果与遗留项见 §9。
> 基线：v1.11.0（2026-11-29）。所有「现状」结论均来自本工作区源码统计，不引用旧文档。
> 约束：保留现有「深色 + 液态玻璃」视觉语言与纯 CSS 方案，不引入 Tailwind / UI 框架（见 AGENTS 禁区 6）。

---

## 0. 结论先行

| 决策 | 结论 |
|---|---|
| 统一方式 | **先立令牌、再抽基础组件、最后逐页替换**；不做一次性 CSS 大重写 |
| 视觉目标 | 保留玻璃质感与封面取色，只收敛「尺寸、层级、间距、状态」四类不一致 |
| 头图体系 | 7 个页面目前有 5 套页头实现，统一为 1 个 `PageHeader` |
| 快捷键 | **全部改成组合键**（Esc 除外）；键位表抽成唯一真源，设置页由它生成，不再手写第二份 |
| 单键例外 | 仅 `Esc`（语义是「取消/关闭」，不是功能动作）；`Space` 不再单独生效 |
| 工期 | 快捷键 0.5~1 天；UI 统一 3~4 天；合计约 4~5 天 |

---

## 1. 现状审计（量化）

### 1.1 尺寸体系发散

对 `src/styles/index.css`（1471 行）、`components.css`（4075 行）、`settings.css`（438 行）统计：

| 维度 | 现状 | 问题 |
|---|---|---|
| `font-size` | **24 种取值**：12px×39、12.5px×26、13px×19、11px×15、11.5px×9、10.5px×7…… | 12 / 12.5 / 13 三段几乎不可辨，却各成一套 |
| `border-radius` | **22 种取值**：99px×30、50%×21、10px×10、14px×6、9px×5、11px×5…… | 同为「小圆角」出现 4/6/8/9/10/11/12px |
| `padding` 简写 | **86 种不同组合** | 行内边距靠手调，跨页不对齐 |
| `z-index` | **11 种**：-1/0/1/2/3/5/30/40/60/80/400 | 浮层叠放靠数字大小猜，新增一层容易压错 |
| 断点 | 7 套（1100/1180/1240/560/720/860/960） | 同一类布局在相似宽度反复改，维护成本高 |
| `!important` | 7 处 | 多为覆盖页面私有样式，是「组件没有统一」的信号 |
| 硬编码颜色 | `components.css` 43 处、`index.css` 43 处、`settings.css` 2 处 | 光影变量已存在，但局部仍写死 hex |

### 1.2 页头各写各的

| 页面 | 现有实现 | 关键差异 |
|---|---|---|
| 日推 `DailyPage` | `.daily-head` / `.daily-head-title` | 标题 **20px / 600**，gap 8 |
| 统计 `StatsPage` | `.stats-head` / `.stats-head-title` | 标题 **19px / 600**，gap 9，图标 9px 间距 |
| 设置 `SettingsPage` | `.settings-head h1` | 标题 **22px / 700** + `letter-spacing .05em`，Syne 字体 |
| 收藏 `LikesPage` | `.sidebar-head` / `.sidebar-title` | 左栏式页头，与页面主标题不同层级 |
| 排行榜 `RankingPage` | `.toplist-nav-title` + `.list-head` | 导航标题与列表头分离，没有页面副标题 |
| 搜索 `SearchPage` | **没有页头** | 只有搜索框，`section` 也没套 `.page` / `.page-pad` |

同一款应用里，一级标题在 19 / 20 / 22px 之间跳动、字重 600 / 700 混用、页边距 20/26 与 0/26 混用——这是「看起来乱」的第一来源。

### 1.3 控件各写各的

`components.css` 里按钮/标签类至少 20 个：`.account-btn`、`.appearance-btn`、`.cache-release-btn`、`.daily-chip`、`.fx-btn`、`.gate-tab`、`.icon-btn`、`.np-lyric-btn`、`.pl-chip`、`.sf-tab`、`.sh-chip`、`.tab`……它们各自定义高度、圆角、悬停与禁用态，导致：

- 同一个「次级按钮」在不同页面高度 26~34px 不等；
- 标签（chip）有的 99px 胶囊、有的 10px 圆角；
- 只有 **4 条 `focus-visible` 规则**，大量可点击元素没有键盘焦点样式；
- 悬停态有的用 `opacity`、有的用 `background`、有的用 `transform`，反馈强度不一致。

### 1.4 快捷键现状

- `useGlobalShortcuts.ts`：**9 个单键**（空格、←/→、↑/↓、F、M、L、P）+ 1 个组合（Ctrl+←/→）。
- 队列排序用 `Alt+↑/↓`（Sidebar.tsx），设置页 `Ctrl+,`（App.tsx）。
- 桌面歌词有两套：窗口内 `L`、全局 `Ctrl+Shift+L`（electron）。
- 设置页 `ShortcutsSection.tsx` 手写一张静态表，与实现分离——**已经漂移过**（表里写「←→ 快进 10 秒」，实现里裸字母全让位逻辑还额外为 P 开例外）。
- 裸字母的风险不是「输入框误触」（输入框已让位），而是**焦点在按钮/页面空白处时误按**：P 会直接切粒子空间，F 会悄悄改收藏，M 会静音且用户常不知道如何恢复。

---

## 2. 目标与非目标

### 2.1 目标

1. 一级标题、副标题、页边距、卡片间距在 7 个页面 + 设置页完全一致。
2. 按钮、图标按钮、标签、页签、输入框、列表行、空态、提示条只有一套外观与状态规则。
3. 字号收敛到 8 档、圆角 5 档、间距 8 档；新增样式默认只允许用令牌。
4. 所有可点击元素具备一致的 `hover / focus-visible / active / disabled` 反馈。
5. 快捷键全部为组合键，单键只保留 `Esc`；键位表唯一真源，设置页自动生成。

### 2.2 非目标

- 不重做布局结构（侧栏宽度、播放页构图、统计图表结构保持）。
- 不改玻璃材质、封面取色、粒子空间等品牌视觉。
- 不引入组件库、CSS-in-JS、Tailwind。
- 不做主题切换（浅色模式不在本轮）。

---

## 3. UI 统一方案

### 3.1 第一层：设计令牌（`src/styles/index.css` 的 `:root`）

在现有 `--guaq-*` 光影令牌之上补一组「结构令牌」，**不改名、不删除旧变量**，避免全量替换引发回归。

```css
/* 间距：4px 基准，只允许这 9 档（0 单独用） */
--sp-1: 4px;  --sp-2: 8px;  --sp-3: 12px; --sp-4: 16px;
--sp-5: 20px; --sp-6: 24px; --sp-7: 32px; --sp-8: 40px;

/* 圆角：小控件 / 卡片 / 大面板 / 胶囊 */
--r-sm: 8px; --r-md: 12px; --r-lg: 16px; --r-xl: 22px; --r-pill: 999px;

/* 字号：8 档（去掉 12.5/13.5 这类半档） */
--fs-2xs: 10.5px; --fs-xs: 11.5px; --fs-sm: 12.5px; --fs-md: 13.5px;
--fs-lg: 15px;   --fs-xl: 18px;  --fs-2xl: 20px;  --fs-3xl: 22px;

/* 控件高度：统一三档 */
--ctl-sm: 28px; --ctl-md: 32px; --ctl-lg: 40px;

/* 层级：只允许这 5 层 */
--z-base: 0; --z-sticky: 40; --z-overlay: 60; --z-modal: 80; --z-toast: 400;

/* 焦点环 */
--focus-ring: 0 0 0 2px color-mix(in srgb, var(--guaq-primary) 55%, transparent);
```

**落地规则**

- 字号：正文统一 `--fs-sm`，次要说明 `--fs-xs`，列表标题 `--fs-md`，页面标题 `--fs-2xl`。
- 圆角：按钮/输入 `--r-sm`，卡片/浮层 `--r-lg`，大面板/播放器 `--r-xl`，标签胶囊 `--r-pill`。
- 间距：页面左右 26px（沿用 `.page-pad`），卡片内 16/20，行间 8/12。
- 颜色：组件层禁止新增 hex；需要透明叠加用 `color-mix(in srgb, var(--...) N%, transparent)`。

### 3.2 第二层：基础组件（`src/components/ui/`）

新增目录，只做「壳」，不承载业务：

| 组件 | 职责 | 替换对象 |
|---|---|---|
| `PageHeader.tsx` | 图标 + 标题 + 副标题 + 右侧动作 + 可选返回 | `.daily-head` / `.stats-head` / `.settings-head` / `.toplist-nav-title` |
| `Card.tsx` | 玻璃卡片容器（padding 两档、可选标题） | 各页 `glass` 面板、`.settings-card` |
| `Button.tsx` | `primary / secondary / ghost / danger` × `sm / md / lg` | `.account-btn`、`.appearance-btn`、`.cache-release-btn`、`.fx-btn`、`.search-go` |
| `IconButton.tsx` | 32×32 方形图标按钮，含 `on` 态与 `aria-label` 强制 | `.icon-btn` 及页面私有图标按钮 |
| `Segmented.tsx` | 页签/筛选段（下划线或胶囊两种外观） | `.sf-tab`、`.gate-tab`、`.tab`、`.daily-chip` 中的筛选类 |
| `Field.tsx` | 标签 + 说明 + 控件 + 错误文案的统一行 | 设置页表单行、账号表单 |
| `EmptyState.tsx` | 图标 + 标题 + 说明 + 主/次动作 | `.empty-block`、各页私有空态 |
| `Notice.tsx` | 信息/成功/警告/错误提示条 | 播放失败条、同步提示、日推「已换成」提示 |
| `Popover.tsx` | 浮层定位/关闭/Esc/焦点恢复的统一基座 | `FxMenu`、`AppearanceMenu`、`LyricPrefsMenu`、`PlaylistMenu` |
| `Dialog.tsx` | 模态基座（遮罩、焦点圈定、Esc） | `ConfirmDialog`、账号弹窗 |

**统一状态规范**

| 状态 | 规则 |
|---|---|
| hover | 背景提升一档（`--glass-fill-hi` 或 primary 8%），不做位移 |
| focus-visible | 统一 `--focus-ring`，`outline-offset: 2px`，禁止 `outline: none` 裸奔 |
| active | 轻微 `scale(.98)` 或亮度回落，持续 ≤120ms |
| disabled | `opacity .45` + `cursor: not-allowed`，不再单独改颜色 |
| 选中/开启 | primary 24% 背景 + 文字 `--text-hi`，不只靠颜色，配 `aria-pressed` |
| 动效 | 统一 180ms `--ease`；`prefers-reduced-motion` 下全部降为 0 |

### 3.3 第三层：页面骨架统一

```
.page（flex:1 / 100% 高）
└─ .page-pad（左右 26px）
   ├─ PageHeader（标题 20px/600 + 副标题 12.5px/low + 右侧动作）
   └─ .scroller（内容区）
```

逐页改造映射：

| 页面 | 动作 |
|---|---|
| 搜索 | 套 `.page` + `.page-pad`，补 `PageHeader`（标题「搜索」/副标题「歌曲、歌手、专辑」）；搜索框保留胶囊，但高度/焦点环走令牌 |
| 收藏 | 左栏 `.sidebar-head` 改为二级栏目标题；主区域补 `PageHeader`（「我的收藏」+ 曲目数） |
| 排行榜 | `.toplist-nav-title` 归入左栏；右侧列表用 `PageHeader`（榜单名 + 更新时间） |
| 日推 | `.daily-head` 直接替换为 `PageHeader`，保留日期 chip 作为右侧动作 |
| 统计 | `.stats-head` 替换；四处 `stats-col-title` 收敛为 `Card` 的 title |
| 设置 | `.settings-head` 替换；`h1` 从 22/700/Syne 改为 20/600，与其它页一致 |
| 播放页 | 不动构图；只把控制条按钮、标签、浮层换成统一组件 |
| 队列/侧栏 | 列表行统一高度/内边距；悬停操作组与键盘焦点一致 |

### 3.4 列表行、空态、加载与错误

- **列表行**：高度 56px（紧凑 48），封面 40px，主标题 `--fs-md`/500，副标题 `--fs-xs`/`--text-low`；操作按钮默认 `opacity .6`，hover/focus 提到 1；整行可点击时必须有 `:focus-visible` 与 `aria-label`。
- **空态**：统一 `EmptyState`，禁止每页写一段 `<p class="xxx-empty">`。文案结构固定为「标题一句 + 说明一句 + 一个主操作」。
- **加载**：列表用 3 行骨架（`Skeleton`），按钮内用 14px spinner；不再用整页转圈。
- **错误**：统一 `Notice` 的 error 变体，文案包含「发生了什么 + 可做什么」，不用裸 `alert` / 顶部漂浮 toast 代替。

### 3.5 断点收敛

保留现有四档桌面宽度（1460 / 1260 / 1180 / 1024）作为布局验证档，但 CSS 里只允许 **3 个断点**：

```css
@media (max-width: 1180px)  /* 控制条/侧栏压缩 */
@media (max-width: 860px)   /* 双栏转单栏 */
@media (max-width: 560px)   /* 窄屏兜底（Web 预览） */
```

原 1100/1240/720/960 的规则合并进最近的一档，避免「1180 改了、1240 没改」的漏配。

### 3.6 存量样式收敛策略

不做一次性重写，按「新增 → 替换 → 删除」三步：

1. 新增令牌与 `ui/` 组件，旧类名保持可用（零视觉变化）。
2. 逐页把 JSX 换成新组件，旧 CSS 规则标记 `/* deprecated: 迁移至 ui/Button */`，不立即删。
3. 全部页面迁移完，用脚本统计旧类名引用为 0 后再删除，避免误删仍在用的样式。

预计 `components.css` 可从 4075 行压到 3000 行以内，硬编码 hex 从 43 降到 ≤5（保留渐变端点与纯黑/纯白特殊效果）。

---

## 4. 快捷键改造

### 4.1 设计原则

1. **所有功能动作至少 2 个键**（修饰键 + 主键），单键只留 `Esc`。
2. 字母类统一 `Ctrl+Alt+字母`：避开浏览器/系统单键，也避开 Windows 输入法的 `Ctrl+Shift` 切换。
3. 方向/翻页类**不用 `Ctrl+Alt+方向`**：Intel 显卡驱动会全局截获这组快捷键（旋转屏幕），Electron 收不到。改为：
   - 快进/快退：`Ctrl+Shift+←/→`
   - 音量：`Ctrl+Shift+↑/↓`
   - 上/下一曲：`Ctrl+Alt+PageUp/PageDown`
4. 组合键匹配用 `KeyboardEvent.code`（物理键位），不受输入法/键盘布局影响。
5. 输入框、文本域、滑杆聚焦时仍然让位；按钮聚焦不再需要为字母键开例外（因为不再有裸字母）。

### 4.2 新键位表

| 功能 | 新键位 | 旧键位 | 说明 |
|---|---|---|---|
| 播放 / 暂停 | `Ctrl+Alt+P` | `Space` | P = Play；不再用空格 |
| 快退 10 秒 | `Ctrl+Shift+←` | `←` | 避开 Intel 的 Ctrl+Alt+方向 |
| 快进 10 秒 | `Ctrl+Shift+→` | `→` | 同上 |
| 上一曲 | `Ctrl+Alt+PageUp` | `Ctrl+←` | PageUp 不参与显卡热键 |
| 下一曲 | `Ctrl+Alt+PageDown` | `Ctrl+→` | 同上 |
| 音量 +5% | `Ctrl+Shift+↑` | `↑` | 避开 Intel 热键 |
| 音量 -5% | `Ctrl+Shift+↓` | `↓` | 同上 |
| 收藏 / 取消收藏 | `Ctrl+Alt+F` | `F` | 字母类统一前缀 |
| 静音 / 取消静音 | `Ctrl+Alt+M` | `M` | 同上 |
| 显示 / 隐藏桌面歌词 | `Ctrl+Shift+L`（全局） | `L` / 已有全局键 | **删除窗口内 L**，只保留全局热键，避免双触发 |
| 进入 / 退出粒子空间 | `Ctrl+Alt+G` | `P` | G = Glass；P 让给播放 |
| 打开设置 | `Ctrl+,` | `Ctrl+,` | 已是组合键，保留平台习惯 |
| 队列上移 / 下移 | `Alt+Shift+↑/↓` | `Alt+↑/↓` | 加 Shift 满足「组合键」；仅队列面板内生效 |
| 关闭菜单 / 弹窗 | `Esc` | `Esc` | 唯一单键例外（取消语义） |

> 说明：`Ctrl+Alt+PageUp/PageDown` 在部分笔记本上需要 `Fn` 才能触发 PageUp/PageDown；若实测不便，备选为 `Ctrl+Alt+Shift+←/→`（与快进键区分 Shift）。

### 4.3 唯一真源

新增 `src/lib/shortcuts.ts`（纯数据 + 纯函数，零 DOM）：

```ts
export type ShortcutGroup = '播放控制' | '界面与浮窗' | '队列'
export interface ShortcutDef {
  id: string
  label: string
  group: ShortcutGroup
  /** 至少一个修饰键；Esc 单独标记 allowSingle */
  keys: { ctrl?: true; alt?: true; shift?: true; meta?: true; code: string }[]
}
export const SHORTCUTS: ShortcutDef[] = [...]
export function matchShortcut(e: KeyboardEvent, defs = SHORTCUTS): string | null
export function formatKeys(def: ShortcutDef): string[]  // 供设置页渲染 kbd
```

- `useGlobalShortcuts.ts` 改成：`const id = matchShortcut(e); switch (id) { ... }`，不再手写 `case 'f'`。
- `ShortcutsSection.tsx` 改为遍历 `SHORTCUTS` 分组渲染，与实现同源，**新增快捷键只改一处**。
- Electron 的 `Ctrl+Shift+L` 是主进程全局热键，无法直接 import 渲染层模块；在 `shortcuts.ts` 里以 `GLOBAL_LYRIC` 常量声明，并由校验脚本比对 `electron/lyricWindow.ts` 中的字符串，防止漂移。

### 4.4 迁移与提示

- 首次启动检测 `localStorage['guaq.shortcuts.notice.v1']`，弹一条 `Notice`：「快捷键已改为组合键，可在设置中查看」，点击直达设置页。
- 设置页快捷键分组保持现有三组，但内容由 `SHORTCUTS` 生成；`kbd` 样式统一（同一高度、圆角、等宽数字）。
- 旧键位**直接移除**，不做兼容期，避免「单键仍偶尔生效」的半迁移状态。

### 4.5 快捷键验收

- `npm run shortcuts:verify`（新增，零网络、零 DOM）：
  1. 除 `Esc` 外，每条快捷键至少含一个修饰键；
  2. 不存在重复键位；
  3. `matchShortcut` 对每条定义返回对应 id；缺修饰键、错 code、输入框场景返回 null；
  4. 设置页渲染项数量 = 定义数量（防止手写表回流）；
  5. `GLOBAL_LYRIC` 与 `electron/lyricWindow.ts` 的注册字符串一致。
- 手动：在搜索框输入含 `p/f/m` 的文本不触发任何动作；在页面空白、按钮聚焦两种情况下逐一触发 12 项动作，确认各一次、无重复。

---

## 5. 分阶段实施

| 阶段 | 内容 | 影响文件 | 预估 | 验收 |
|---|---|---|---|---|
| A. 快捷键 | `shortcuts.ts` + hook 改造 + 设置页同源 + 一次性提示 + 校验脚本 | `src/lib/shortcuts.ts`、`useGlobalShortcuts.ts`、`ShortcutsSection.tsx`、`Sidebar.tsx`、`App.tsx`、`scripts/shortcuts-verify.mjs`、`package.json` | 0.5~1 天 | `shortcuts:verify` 全过；手动 12 项无重复 |
| B. 令牌与基础组件 | 补结构令牌；新增 `ui/` 9 个组件（先不替换页面） | `styles/index.css`、`components/ui/*`、`styles/ui.css`（新增） | 1~1.5 天 | `check/lint/build`；旧页面视觉零变化 |
| C. 页面骨架 | 6 个页面换 `PageHeader`，统一页边距/标题 | `SearchPage`、`LikesPage`、`RankingPage`、`DailyPage`、`StatsPage`、`SettingsPage` + CSS | 1~1.5 天 | 三档宽度截图：标题基线/左边距一致 |
| D. 控件与状态 | 按钮/标签/页签/输入/列表行/空态/提示条/浮层替换 | `components/*`、`styles/components.css`、`settings.css` | 1.5 天 | 同类控件跨页高度/圆角/焦点一致 |
| E. 收尾 | 删除弃用类、文档、全量回归 | CSS、`docs/` | 0.5 天 | 旧类引用 0；`components.css` 行数下降；`check/lint/build` |

> A 与 B 可并行；C 依赖 B；D 依赖 C；E 最后。

---

## 6. 验证清单

**静态**

- `npm run check`、`npm run lint`、`npm run build` 全绿。
- `npm run shortcuts:verify` 全过。
- 脚本统计：组件层新增 hex = 0；`font-size` 非令牌取值 ≤10 处（需逐条注明理由）。

**视觉/交互**

- 1460 / 1180 / 1024 三档宽度，逐页检查：标题层级、页边距、卡片间距、滚动条、底部不裁切。
- 自定义背景模式（亮图）下检查文字对比度与玻璃可读性，不因统一而回退。
- 键盘走查：Tab 顺序、focus-visible 可见、弹层 Esc 关闭后焦点回原按钮。
- `prefers-reduced-motion` 下无持续动画。

**回归**

- 播放页控制条、频谱、歌词滚动不受 CSS 令牌影响。
- 设置页 7 个分区切换后滚动位置与之前一致。
- 队列拖拽/键盘排序仍可用（新键位 `Alt+Shift+↑/↓`）。

---

## 7. 风险与回滚

| 风险 | 影响 | 缓解 |
|---|---|---|
| CSS 全局令牌改动波及玻璃材质 | 播放页/浮层观感变化 | 令牌只加不改；分阶段提交；每阶段三档截图对比 |
| 组件替换漏掉页面私有状态 | 按钮 hover/disabled 回归 | 旧类保留到 E 阶段，最后用引用统计删除 |
| 快捷键肌肉记忆 | 用户短期不适应 | 一次性提示 + 设置页可查；Esc 保留 |
| `Ctrl+Shift+方向` 与输入法切换冲突 | 中文输入时误切 | 输入框内全部让位；仅非输入场景生效 |
| PageUp/PageDown 需 Fn | 笔记本上下一曲不便 | 备选 `Ctrl+Alt+Shift+←/→`，实测后定稿 |

**回滚**：UI 按阶段独立提交，任一阶段可单独回退；快捷键保留旧实现文件直到 A 阶段验收通过，回滚即恢复旧 hook 与设置表。

---

## 8. 需要拍板的 2 点（括号内为建议）

1. **`Space` 是否彻底取消**？建议按本文取消（`Ctrl+Alt+P` 替代）。若希望保留「空格播放/暂停」这一媒体习惯，可把它作为第二个单键例外。
2. **快进/快退键位**：建议 `Ctrl+Shift+←/→`；若你的键盘 PageUp/PageDown 需要 Fn，建议改用 `Ctrl+Alt+Shift+←/→` 并同步调整上/下一曲。

未拍板项按建议执行；实施中途若发现系统级冲突（显卡/输入法吞键），只调键位，不改「全组合键」原则。

## 9. 实施结果（2026-11-29，v1.12.0）

- **阶段 A（快捷键）已完成**：`src/lib/shortcuts.ts` 15 条定义落地；`useGlobalShortcuts` 改为按 id 分派；`App.tsx` 的独立 `Ctrl+,` 监听删除；队列排序改用 `scope='queue'`；设置页键位表与一次性迁移提示均由真源生成。`npm run shortcuts:verify` 全过（定义完整性 / 匹配行为 / 输入焦点让位 / 设置页同源 / 主进程全局键一致）。
- **阶段 B（令牌 + 基础件）已完成**：`:root` 追加 sp / r / fs / ctl / z / focus-ring 与语义状态色；`ui.css` 与 `src/components/ui/` 七个基础件落地并在 `main.tsx` 导入。
- **阶段 C（页面头）已完成**：日推、统计、设置、搜索、收藏改用 `PageHeader`；排行榜右栏拆 `.ranking-main` 并把页头固定在列表上方。搜索页去掉与空态重复的副标题；副标题限宽由 `72ch` 改 `760px`（修掉统计页中文句中硬折行）。
- **阶段 D（控件/空态/提示）部分完成**：搜索、排行榜、日推、收藏的空态改 `EmptyState`，失败提示改 `Notice`；播放控制条尺寸收进 `--ctl-*`/`--r-xl`；旧 `.icon-btn`/`.list-retry`/`.empty-block` 由 `ui.css` 兼容层接令牌。队列侧栏空态、设置页表单控件仍走旧样式。
- **验证**：`npm run check` / `npm run lint` / `npm run build` / `npm run shortcuts:verify` 全绿；Edge headless + CDP 截图走查 1460 宽六页 + 日推 1180/1024 两档。
- **未完成/遗留**：`.settings-head`、`.stats-head*`、`.daily-head*`、`.list-head` 等旧页头 CSS 已无引用但未删除；浅色自定义背景未做真机走查；规划中的「全量组件替换」只覆盖了页头、空态与提示，列表行/浮层/表单未逐项替换。

