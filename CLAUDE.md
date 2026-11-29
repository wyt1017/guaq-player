# CLAUDE.md — GUAQ 桌面音乐播放器（Claude 专用）

> **权威完整说明见 [`AGENTS.md`](./AGENTS.md)**，本文件只给 Claude 增补「执行偏好与硬性禁忌」，
> 不重复架构细节。改动前务必先读 AGENTS.md 第 1/5 节。

GUAQ 是 Electron + React + Vite 的液态玻璃桌面播放器，包名 `liquid-glass-player`。当前版本以根目录 `package.json` 为准（1.12.1）；功能、命令与目录地图见根目录 `README.md`，架构与禁区见 `AGENTS.md`。

## 执行偏好

- **先读再改**：改动任何模块前，先读 AGENTS.md 第 1 节（模块职责）+ 目标文件顶部注释。本项目注释含大量
  「为什么这样写」与历史坑，是最高优先级上下文。
- **保持双 tsconfig 一致通过**：提交前跑 `npm run check` 和 `npm run lint`，两者都是 error 级门槛。
- **注释风格**：新增/修改关键逻辑时，用中文写清动机与边界条件，与既有详尽注释风格一致。
- **样式**：纯 CSS，视觉令牌走 `src/styles/index.css` 的 `--guaq-*` 变量；不要引入 Tailwind 或组件库。
- **React 严格模式**：`src/main.tsx` 用 `StrictMode`，effect 会双执行。异步请求的并发去重必须
  「复用同一 Promise 并让两边一起 await」，**不能**「看到进行中就 return」——否则第二次空转、
  第一次结果被序号守卫丢弃，界面永远停在 loading（日推曾因此无限转圈）。

## 硬性禁忌（违反会破坏构建/安全模型）

1. 不要改 `electron/preload.ts` 的白名单暴露面——永远不能把 `ipcRenderer` 整体交出去。
2. 不要削弱 `server/music.ts` 的 token 校验与取源体检（`isPreviewSize`，「宁漏不误」），也不要在 vite 中间件另写取源逻辑（必须复用 `handleMusicRequest` 单一路径）。
3. 不要给 `server/music.ts` 加业务/推荐逻辑：为日推新增的 `type=simi`（相似歌曲）是**只读端点**，必须与 `url`/`lrc` 一样校验 token；其它推荐策略一律留在 `src/lib/recommend.ts`。
4. 不要削弱 `mediaProtocol.ts` / `vite.config.ts` 的 SSRF 防护（`isPrivateHost`，封死 file:// 与内网/云元数据）。
5. 不要改 `vite.config.ts` 的 `base:'./'`（Electron file:// 加载依赖相对路径），不要改产物路径 `dist-electron/main.js` 与 `.cjs` preload。
6. 不要动 `tsconfig*.json` 的 `strict` / `noUnused*` 开关，不要做无需求的迁移类大改（CSS→Tailwind、状态→外部 store、改 eapi 加密适配等）。
7. 不要整体重写定制脚本（`scripts/diagnose-standalone.mjs`、`build-electron.mjs`、`dev-desktop.mjs`）；新脚本新建文件并在 `package.json` 注册。
8. 不要改动 `electron/main.ts` 启动顺序（`setPath('userData')` 必须在单实例锁与 `whenReady` 之前）。

## 调试入口

- 渲染层：`npm run dev` → `http://localhost:5180`，看 `[dbg]` 日志。
- 桌面端：`npm run dev:desktop`（沙箱问题加 `GUAQ_NO_SANDBOX=1`）。
- 取源/试听排查：`npm run diagnose`，按 `via`/`reason` 定位。
- 验证改动：先 `npm run check` + `npm run lint`，桌面相关改动再 `npm run dev:desktop` 实际启动确认能播。
