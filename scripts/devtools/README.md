# scripts/devtools — 开发期排障工具（非产品代码）

这些脚本通过 Chrome DevTools Protocol（CDP）驱动真实 Electron 窗口做检查/截图，
**不参与构建与打包**，也不被 `npm run` 任何脚本引用。放在这里是为了让 `scripts/`
根目录只保留真正参与构建/运行的脚本。

统一入口：`scripts/lib/electron-launch.mjs` 的 `launchElectron()` +
`waitForCdp()`，它们已处理三个受限环境的坑（ELECTRON_RUN_AS_NODE 剔除、
Chromium 沙箱不可用时自动回退 `--no-sandbox`、Windows 控制台 UTF-8 代码页）。

用法（都在项目根目录执行）：

```powershell
$env:GUAQ_NO_SANDBOX='1'          # 受限环境/容器里建议直接带上
node scripts/devtools/cdp-shot.mjs
```

| 脚本 | 用途 |
|---|---|
| `cdp-electron.mjs` | 通用 CDP 连接样板：起 Electron、连页面、暴露 evaluate 能力 |
| `cdp-shot.mjs` | 截图（用于视觉回归对比） |
| `cdp-ab.mjs` | A/B 对比两次渲染结果（如开关某个样式前后的像素差异） |
| `cdp-pixels.mjs` | 像素级采样（读具体坐标颜色，验证设计令牌是否生效） |
| `cdp-probe.mjs` | 早期探针（0.6.x 之前），查 DOM 结构与样式计算值 |
| `cdp-probe2.mjs` | 探针增强版：批量查询多元素布局/对比度 |
| `cdp-lyricmenu.mjs` | 桌面歌词设置菜单的交互检查 |
| `verify-resolve.mjs` | 取源链路校验（不依赖界面，直接跑 resolve 逻辑） |
| `verify-e2e-lyric.mjs` | 歌词端到端校验：真实搜索→播放→检查译文配对、制作人信息过滤、当前行高亮 |
| `verify-appearance.mjs` | 外观校验：歌词主题（glass/focus/flow）与背景模式（blob/cover/wave）的计算样式与 DOM 结构切换 |
| `verify-search-dedupe.mjs` | 搜索去重与平台计数校验：用真实三平台数据复现 `dedupeSongs`，断言「tab 角标 == 该平台实际列表条数」（曾出现角标 50 而只显示 21） |
| `verify-virtual-scroll.mjs` | 虚拟滚动校验：反复滚到底，断言 `scrollHeight` 与「条数 × 真实步进」吻合、能滚到最后一条（曾因占位被 flex 压成 0 高而滚不到末尾） |
| `verify-smoke.mjs` | 冒烟测试：应用能否挂载、六个视图能否切换、有无运行时报错 |

## 注意

- 这些脚本会启动真实 Electron 进程；跑完请确认没有残留 `electron` 进程。
- 它们连的是**已构建的 `dist/`**（`loadFile`），改了源码要先 `npm run build:renderer`。
- 一次性调试脚本用完即可删除；若某项检查需要长期保留，请在此表登记用途。
