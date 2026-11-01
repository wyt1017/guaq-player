# GUAQ 功能扩充 · GitHub 调研清单

> 调研日期：2026-10-31 ｜ 对应版本：1.6.6
> 范围：GitHub 上与 GUAQ 技术栈/形态接近的开源项目、可直接复用的库、以及可落地为功能的数据源。
>
> **结论先行**：GUAQ 的播放链路、歌词、音效、统计、推荐已经比较完整。真正缺的不是「再加一个音源」，
> 而是三类能力：
> 1. **桌面播放器的本地资产**——本地曲库、耳机校正、分享卡片；
> 2. **系统级存在感**——Discord / Last.fm、迷你窗；
> 3. **浏览与播放深度**——歌手/专辑页、播放速度、BPM。
>
> 下文按投入产出排序。许可证已标；**AGPL 项目一律只借思路、不搬代码**。

---

## 0. 先盘清楚：这些已经有了，别重复造

| 已具备 | 位置 | 备注 |
|---|---|---|
| 译文歌词 | `src/hooks/player/lyric.ts` 的 `attachTrans` | 按时间戳对齐，主词 offset 统一套用 |
| 逐字歌词（yrc） | `parseYrc` | v0.8.0 接入；v0.8.6 按需求改回整行高亮 |
| 歌词主题 / 背景模式 | `data-lyric-theme`、`data-bg` | 玻璃 / 聚焦 / 流光；solid / glass / blur / cover / cover-blur |
| 桌面歌词浮窗 | `electron/lyricWindow.ts` | 置顶、锁定、单双行、配色、字号 |
| 音效链 | `src/lib/audio/fxChain.ts` | 10 段 EQ、重低音、混响、HRTF 空间、limiter、真旁路 |
| 频谱 / 粒子空间 | `analyser.ts`、`ParticleSpace.tsx` | 1024 FFT 细节节点 + 粉噪补偿 |
| 日推 / 统计 / 榜单 / 收藏 / 队列 | `dailyRecommend.ts`、`playStats.ts` 等 | 已有完整闭环 |
| 托盘 / MediaSession / 全局快捷键 | `electron/tray.ts`、`useMediaSession.ts` | — |
| 本地缓存 + Range + SSRF 防护 | `audioCache.ts`、`mediaProtocol.ts` | `guaq-media://local` 目前只放行 audio-cache |
| 专注模式 / 睡眠定时 | 已移除 | 见 `docs/实施记录.md`；当前 `src/` 里没有 sleep timer |

**当前明显缺口**：本地音乐库、歌手/专辑详情页、播放速度、BPM/调性、Last.fm/Discord、分享卡片、
迷你播放器、耳机校正。下面逐项说。

---

## 1. 总表（按性价比排序）

| 优先级 | 能力 | 参考仓库 / 数据源 | 许可证 | 估时 | 风险 |
|---|---|---|---|---|---|
| P0 | LRCLIB 歌词兜底 | [tranxuanthang/lrclib](https://github.com/tranxuanthang/lrclib) ★2.2k | MIT | 0.5 天 | 低 |
| P0 | AutoEq 耳机校正导入 | [jaakkopasanen/AutoEq](https://github.com/jaakkopasanen/AutoEq) ★16.4k | MIT | 1–2 天 | 低 |
| P0 | 繁简 / 日文罗马音 | [opencc-js](https://github.com/nk2028/opencc-js) ★362、[kuroshiro](https://github.com/hexenq/kuroshiro) ★1.0k | MIT / Apache | 0.5–1 天 | 低 |
| P0 | 睡眠定时 + 淡出 | 无依赖 | — | 0.5 天 | 低 |
| P0 | 歌词分享卡片 | [BeatPrints](https://github.com/TrueMyst/BeatPrints) ★1.1k、[Rush](https://github.com/shub39/Rush) ★1.0k | NOASSERTION / GPL | 1 天 | 低 |
| P1 | 本地音乐库 | [music-metadata](https://github.com/Borewit/music-metadata) ★1.3k | MIT | 4–6 天 | 中高 |
| P1 | 歌手 / 专辑页 + 搜索分类 | [YesPlayMusic](https://github.com/qier222/YesPlayMusic) ★33.5k | MIT | 3–4 天 | 中 |
| P1 | 播放速度 / 变调 | 原生 `playbackRate`；变调再考虑 [SoundTouchJS](https://github.com/cutterbl/soundtouchjs) ★312 | 原生无依赖 / LGPL-2.1（仅变调） | 0.5–2 天 | 低 |
| P1 | BPM / 能量分析 | [web-audio-beat-detector](https://github.com/chrisguttandin/web-audio-beat-detector) ★679 | MIT | 2 天 | 中 |
| P1 | Discord Rich Presence | [discordjs/RPC](https://github.com/discordjs/RPC) ★500 | MIT | 1 天 | 低 |
| P1 | Last.fm 记录 + 标签 | [lastfm](https://www.npmjs.com/package/lastfm) | MIT | 2 天 | 中 |
| P1 | 歌单导入 / 导出 | [lx-music-desktop](https://github.com/lyswhut/lx-music-desktop) ★54.9k | 参考格式 | 1 天 | 低 |
| P2 | 波形进度条 | [wavesurfer.js](https://github.com/katspaugh/wavesurfer.js) ★10.5k | BSD-3 | 1–2 天 | 中 |
| P2 | 迷你播放器 | Electron 原生；Mineradio 内存笔记 | — | 2 天 | 中 |
| P2 | Butterchurn 可视化 | [jberg/butterchurn](https://github.com/jberg/butterchurn) ★2.0k | MIT | 1–2 天 | 中 |
| P2 | 液态玻璃折射升级 | [rdev/liquid-glass-react](https://github.com/rdev/liquid-glass-react) ★6.6k | MIT | 2–3 天 | 中高 |
| P2 | Subsonic / Navidrome | [Navidrome](https://github.com/navidrome/navidrome) ★24.5k、[Feishin](https://github.com/jeffvli/feishin) ★10.3k | GPL（参考） | 3–5 天 | 中 |
| P2 | 电台模式 | [Radio Browser](https://www.radio-browser.info) | 免费 API | 2–3 天 | 中 |
| P2 | MusicBrainz 标签补全 | [MusicBrainz](https://musicbrainz.org) | 免费 API | 2–3 天 | 中 |

---

## 2. 第一梯队：一天左右就能听见变化

### 2.1 LRCLIB 歌词兜底（0.5 天，P0）

**解决什么问题**：网易云没版权 / 冷门 / 外语歌经常返回空歌词；本地文件也没有在线歌词。
LRCLIB 是免费、无需 API Key 的开放歌词库，返回**带时间轴的 LRC**。

**实测**（2026-10-31）：

```text
GET https://lrclib.net/api/search?q=晴天 周杰伦
→ 200，20 条结果，前 3 条均 syncedLyrics=true，duration=270
```

**落点**：

1. `server/music.ts` 新增只读端点 `type=lrclib`（沿用 `url`/`lrc` 的 token 校验与缓存约定），
   入参 `name/artist/duration`，内部调 `GET /api/get?artist_name=&track_name=&duration=`；
2. `src/hooks/player/lyric.ts` 的 `fetchLyrics`：主歌词为空或没有时间轴时，才回退 LRCLIB；
3. 匹配规则：曲名/歌手归一化后相等 + 时长容差 ±2s；优先 `syncedLyrics`，没有则用 `plainLyrics` 但只显示不滚动；
4. 结果按 `name|artist|duration` 缓存到 localStorage（带 7 天 TTL），避免每次切歌都打接口。

**注意**：LRCLIB 是社区库，歌词版权仍归原权利人；只做「主源缺失时的兜底」，不要替换网易云主路径。
接口有速率限制，必须缓存 + 失败静默降级。

---

### 2.2 AutoEq 耳机校正导入（1–2 天，P0）

**为什么值得做**：现有 EQ 是固定 10 段（31Hz–16kHz），只能做「风格化」调整；
AutoEq 提供**按耳机型号测量的参数均衡曲线**，能把「轰头 / 齿音 / 低频浑浊」修掉。
这是现有音效链的自然延伸，也是很多播放器没有的能力。

**数据格式**（AutoEq 的 `ParametricEQ.txt`）：

```text
Preamp: -6.2 dB
Filter 1: ON PK Fc 21 Hz Gain 6.0 dB Q 0.70
Filter 2: ON PK Fc 105 Hz Gain -1.2 dB Q 1.40
...
```

**落点**：

1. `src/lib/audio/fxPresets.ts` 增加 `ParametricEqProfile` 类型与解析器（纯函数，便于单测）；
2. `fxChain.ts` 在 10 段 EQ 之前插入「Preamp GainNode + N 个 peaking BiquadFilter」，
   与现有 EQ 串联；关闭校正时整段旁路；
3. `FxMenu.tsx` 增加「耳机校正」区：导入 `.txt` / 重置 / 显示当前型号与 Preamp；
4. 持久化到 `useFxSettings`（逐字段校验，脏数据回默认）；
5. **必须扩 `npm run fx:verify`**：导入一份已知曲线，量化 20Hz–20kHz 的频响偏差、旁路前后峰值、
   与 limiter 的串联不爆音。Web Audio 接错线不会抛异常，只会「听起来没差别」。

**注意**：AutoEq 是 MIT，数据是测量结果；不要整包内置几千份曲线（体积大），
按需导入文件即可，最多内置 10–20 个热门型号做示例。

---

### 2.3 繁简转换 / 日文罗马音（0.5–1 天，P0）

**解决什么问题**：港台歌词是繁体、日语歌看不懂、粤语歌想要罗马音。
这是「看歌词」体验里成本最低、感知最强的一档。

**落点**：

- 繁简：`opencc-js`（MIT + Apache-2.0，体积小）在 `LyricLines` 渲染前转换；
  在 `LyricPrefsMenu` 加「简体 / 繁体 / 原文」三选一，持久化；
- 日文：`kuroshiro`（MIT）+ `kuroshiro-analyzer-kuromoji`。词典体积较大（约几十 MB），
  建议**按需懒加载**，或只在检测到日文假名时加载；否则先不做；
- 转换结果按 `songId + 模式` 缓存在内存，不要每帧转；
- 转换只影响显示，不改 `lyric.ts` 的原始数据，避免影响翻译对齐与导出。

**替代方案**：如果不想背日语词典，可先用 `wanakana`（MIT，仅假名→罗马音）覆盖纯假名歌词，
汉字歌词不转换；成本更低。

---

### 2.4 睡眠定时 + 淡出（0.5 天，P0）

**现状**：专注模式整体移除后，当前没有 sleep timer。它不是「专注模式」的附属品，
可以独立做一个极简版：

- 入口放在 `FxMenu` 或标题栏「定时」菜单；
- 预设 15 / 30 / 60 / 90 分钟 + 「播完当前歌」；
- 到点前 10 秒线性淡出（直接 ramp `audio.volume` 或 FxChain 的干声增益），
  然后 `pause()`；手动播放 / 切歌时取消定时；
- 用 `setTimeout` 存结束时间戳，窗口隐藏/恢复时按 `Date.now()` 校正，避免后台节流漂移；
- 不写 localStorage（一次性操作），但可在托盘菜单显示剩余时间。

**注意**：如果用户当初移除专注模式就是不喜欢「定时」这类功能，这一项可以先跳过。

---

### 2.5 歌词分享卡片（1 天，P0）

**参考**：[BeatPrints](https://github.com/TrueMyst/BeatPrints)（Pinterest 风格海报）、
[Rush](https://github.com/shub39/Rush)（歌词分享）。两者许可证分别是 NOASSERTION / GPL，
**只看交互与版式，不复制代码**。

**做法**（纯自研，成本很低）：

1. 在播放页右键 / 菜单加「生成分享卡片」；
2. 1080×1440 canvas：封面（模糊铺底 + 主图）、当前歌词、歌名/歌手、日期、GUAQ 标识；
3. 用 `useCoverPalette` 的 `--guaq-primary/accent` 上色，保证每张卡片跟封面协调；
4. `canvas.toBlob()` → 新增 `window.guaq.saveImage(bytes, suggestedName)` IPC →
   主进程 `dialog.showSaveDialog` + `fs.writeFile`；
5. 可选：复制到剪贴板（`navigator.clipboard.write` + `ClipboardItem`）。

**注意**：这是 preload 公共 API 变更，需同步 `GuaqApi` 类型与主进程 handler；
图片不要走 `data URL` 跨进程大对象，直接传 `Uint8Array` 并限制大小。

---

## 3. 第二梯队：把「播放器」补成「音乐应用」

### 3.1 本地音乐库（4–6 天，P1，最大缺口）

**参考**：[music-metadata](https://github.com/Borewit/music-metadata)（MIT，解析 ID3/FLAC/MP4、
内嵌封面、时长、码率）、[harmonoid](https://github.com/harmonoid/harmonoid)（本地库 UX）、
[lrcget](https://github.com/tranxuanthang/lrcget)（批量补歌词）。

**落点**：

1. 主进程 `electron/library.ts`：`dialog.showOpenDialog({ properties: ['openDirectory'] })`
   → 递归扫描音频扩展名（mp3/flac/m4a/ogg/wav）→ `music-metadata` 解析；
2. 索引落 `userData/library.json`（歌曲路径、mtime、大小、标签、封面缓存路径、duration、bitrate）；
   增量扫描按 `mtime + size` 判断，避免每次全盘重扫；
3. 封面导出到 `userData/library-covers/<hash>.jpg`，列表只引用 `guaq-media://proxy` 或本地协议，
   不要把 base64 塞进 React 状态；
4. **扩展 `mediaProtocol` 白名单**：目前 `localAudioAllowed()` 只允许 audio-cache；
   需要增加「用户授权的曲库根目录」集合（持久化 + 规范化 + 防路径穿越），
   而不是简单放开整个磁盘；
5. 新视图 `library`：歌手/专辑/文件夹三种分组、搜索、排序、播放全部、加入队列；
6. 同目录 `.lrc` 自动关联；没有歌词时走 2.1 的 LRCLIB 兜底；
7. 解析放 `worker_threads`，避免大目录卡住主进程；封面懒加载。

**风险**：大目录（几万首）扫描与封面解码是主要性能坑；`music-metadata` v12 是 ESM，
主进程已用 esbuild 打 CJS，需要确认打包兼容。建议先做「单目录 + 500 首以内」的 MVP。

---

### 3.2 歌手 / 专辑页 + 搜索分类（3–4 天，P1）

**现状**：`server/music.ts` 已经支持 `type=artist`、`type=album`、`type=playlist`
（`meting.artist/album/playlist`），但渲染层没有对应页面；`SongRow` 的歌手名只是文本。

**参考**：[YesPlayMusic](https://github.com/qier222/YesPlayMusic)（MIT，33.5k）的歌手页/专辑页/
搜索分类交互；只学信息架构与版式。

**落点**：

1. `SongRow` 的歌手名改为可点击（多歌手逐个链接）；
2. 新增 `ArtistPage` / `AlbumPage`：头像/封面、简介、热门歌曲、专辑列表、播放全部；
3. 搜索页增加「歌曲 / 歌手 / 专辑 / 歌单」分类 tab；现有平台筛选保留；
4. 路由仍走 `App.tsx` 的 `view` 状态，新增 `view='artist'|'album'` + 选中 id；
   注意 `loadView()` 的白名单与 `particle` 临时模式的处理；
5. 详情页数据走现有 `musicJson` transport，不新增服务端逻辑（除非分页/字段缺失）。

**收益**：这是「播放器 → 音乐应用」最直观的一步；也是目前浏览链路里最明显的断点。

---

### 3.3 播放速度 / 变调（0.5–2 天，P1）

- **只做速度**：`audio.playbackRate = 0.5…2.0`，Chromium 默认 `preservesPitch=true`，
  不会变调；UI 放在 `FxMenu` 或播放控制菜单，显示 `1.0×` chip；切歌保持当前速度（可配置）。
- **要变调**：`SoundTouchJS`（LGPL-2.1）做 tempo/pitch 独立控制；LGPL 动态链接可用，
  但会增加音频图复杂度，且与现有 FxChain / Analyser 的接线要重新验证。
- **注意**：`playbackRate` 会改变 `currentTime` 的推进速度，歌词同步用的是 `audio.currentTime`，
  天然跟随；但 MediaSession 的 positionState 与睡眠定时器要按真实时间算。
- 建议先做速度，不做变调；播客/学习场景够用。

---

### 3.4 BPM / 能量分析（2 天，P1）

**参考**：[web-audio-beat-detector](https://github.com/chrisguttandin/web-audio-beat-detector)（MIT，679）、
[meyda](https://github.com/meyda/meyda)（MIT，1.7k）。**不要用 essentia.js（AGPL-3.0）**，
除非你接受 AGPL 或把它隔离成独立进程/服务。

**落点**：

1. 对已缓存音频文件 `decodeAudioData` → `analyze()` 得 BPM；放 Web Worker，避免卡 UI；
2. 结果按 `songId` 存 IndexedDB / localStorage（BPM + 置信度 + 分析版本）；
3. 展示：播放页 chip「BPM 128」；统计页加「BPM 分布」；
4. 玩法：随机播放时按 BPM 相近过渡（可选开关）；粒子/频谱的脉冲可参考 BPM 做相位对齐
   （现有 `readEnergy` 已够用，BPM 只是锦上添花）。

**注意**：BPM 检测对古典/自由节奏不准；只展示不参与硬逻辑，避免「分析错了还影响播放」。
分析一次约几百毫秒到几秒，必须缓存，不要每切歌都算。

---

### 3.5 Discord Rich Presence（1 天，P1）

**参考**：[discordjs/RPC](https://github.com/discordjs/RPC)（MIT，500）、
[discord-music-presence](https://github.com/ungive/discord-music-presence)（★3.6k，思路）。

**落点**：

1. 主进程持有 RPC client，渲染层通过 `window.guaq` 发 `{title, artist, album, playing, position}`；
2. 需要 Discord Application Client ID（开发者后台建一个，免费）；用户可在设置里开关；
3. 更新节流：切歌/暂停立即更新，进度每 15–30 秒一次（Discord 自己会走时间）；
4. 封面：最稳妥的是把图片上传到 Discord 应用的 Assets 再用 `largeImageKey` 引用；
   外链封面在不同客户端版本上支持不一致。**先只做文字 + 时间**，别承诺封面；
5. 隐私：默认关闭，开启时说明「会向 Discord 暴露当前歌曲」。

---

### 3.6 Last.fm 记录 + 标签（2 天，P1）

**参考**：[lastfm](https://www.npmjs.com/package/lastfm)（MIT）、
[web-scrobbler](https://github.com/web-scrobbler/web-scrobbler)（★3.1k）、
[pano-scrobbler](https://github.com/kawaiiDango/pano-scrobbler)（★2.3k）。

**两件事一起做，性价比最高**：

1. **Scrobble**：设置里填 API Key / Secret，走桌面授权（浏览器打开 token 页）；
   播放到 50% 或 4 分钟时 scrobble，暂停/恢复发 now playing；离线时进队列，联网补传；
2. **标签补全推荐**：`artist.getTopTags` / `track.getSimilar` 可以作为现有日推的
   「外部曲风信号」——这正好补上 `AGENTS.md` 里说的「曲库没有 genre 字段」。
   但 Last.fm 对中文歌覆盖一般，建议只作为**加分项**，不替代现有的榜单交集与 `simi` 通道；
3. 必须缓存 + 限流；API Key 不能硬编码在仓库里，用设置项或构建时环境变量。

**注意**：Last.fm 的 scrobble 有「至少 30 秒 / 50%」规则；重复 scrobble 要去重。

---

### 3.7 歌单导入 / 导出（1 天，P1）

**参考**：[lx-music-desktop](https://github.com/lyswhut/lx-music-desktop)（★54.9k）的 JSON 歌单格式。

- 导入：`*.json`（LX Music 格式）/ 网易云歌单链接 / 纯文本「歌名 - 歌手」；
- 导出：JSON（可回导）/ M3U（给其他播放器）；
- 匹配：按「归一化歌名 + 歌手集合」匹配现有搜索，匹配不到的报告出来，不要静默丢弃；
- 落点：`PlaylistMenu` 增加导入/导出；主进程只负责文件对话框与读写，匹配逻辑放渲染层。

**注意**：LX Music 的格式可能随版本变化，导入时做字段兼容与容错；不要把它的音源插件一起接进来。

---

## 4. 视觉 / 桌面实验（想换口味再做）

### 4.1 Butterchurn（Milkdrop）可视化（1–2 天，P2）

- 仓库：[jberg/butterchurn](https://github.com/jberg/butterchurn)（MIT，★2.0k）+
  `butterchurn-presets`（MIT）。
- 做法：新增全屏「可视化」模式（或粒子空间里的一个子模式），`connectAudio(analyser)`，
  WebGL canvas 渲染，预设轮播；`Esc` 退出。
- 注意：60fps + 高分辨率下 GPU 占用高；窗口隐藏时必须暂停（`document.visibilityState`）；
  `prefers-reduced-motion` 下默认不自动轮播。它与「液态玻璃」气质不冲突，因为它是**可选模式**，
  不是默认背景。

### 4.2 液态玻璃折射升级（2–3 天，P2，高风险）

- 参考：[rdev/liquid-glass-react](https://github.com/rdev/liquid-glass-react)（MIT，★6.6k）、
  [liquid-dom](https://github.com/AndrewPrifer/liquid-dom)（★2.6k）、
  [liquidGL](https://github.com/naughtyduk/liquidGL)（WebGPU，★1.0k）。
- 现有玻璃是「blur + 渐变 + 高光」，缺少真实折射。可以用 SVG `feDisplacementMap` +
  边缘高光做「真玻璃」效果，但**只建议用在播放键、进度条旋钮、菜单边缘**，
  不要整页铺（GPU 与可读性都会崩）。
- 必须提供 `prefers-reduced-transparency` / 低性能降级回现有 CSS；
  改完做像素级对比，避免文字对比度跌破 WCAG。

### 4.3 迷你播放器（2 天，P2）

- Electron 原生 `BrowserWindow`（frameless、alwaysOnTop、skipTaskbar），约 360×140；
- 复用 `guaq-media://proxy` 封面，不要传 data URL；状态通过 IPC 同步，参考 `lyricWindow.ts`；
- 托盘菜单加「迷你播放器」开关；关闭主窗口时按用户偏好决定是否保留；
- 先读 `docs/Mineradio内存管理调研报告.md` 的迷你窗状态缓存/引用释放教训，
  避免封面 data URL 常驻导致内存上涨。

### 4.4 电台模式（2–3 天，P2）

- 数据源：[Radio Browser](https://www.radio-browser.info) 免费 API（实测 200，按名称搜 jazz 正常）；
- 与点播队列不同：直播流没有 duration/seek，需要单独的「电台」视图与播放状态；
- 可作为「不知道听什么」时的入口，和日推互补。

### 4.5 MusicBrainz 标签补全（2–3 天，P2）

- 实测 `周杰伦` → `周杰倫`，tags: `rock / pop / chinese / pop rap / mandopop`；
- 可作为日推曲风的补充信号，但中文匹配率不稳、有 1 req/s 限流；
- 建议只做「歌手标签展示 + 可选参与推荐」，不要让推荐强依赖它。

---

## 5. 不建议直接搬的东西（许可证 / 架构 / 法律）

| 项目 | 许可证 | 结论 |
|---|---|---|
| [Folia](https://github.com/chthollyphile/folia-major) ★10.5k | **AGPL-3.0** | 只借「歌词主题化」思路；复制代码会传染整个项目 |
| [Mineradio](https://github.com/XxHuberrr/Mineradio-paused) ★11.3k | **NOASSERTION** | 默认保留所有权利；粒子/镜头/迷你窗只能看交互，不搬代码 |
| [SPlayer](https://github.com/SPlayer-Dev/SPlayer) ★7.4k | **AGPL-3.0**（已归档） | 逐字歌词/任务栏歌词思路可看，代码不能用 |
| [AMLL](https://github.com/amll-dev/applemusic-like-lyrics) ★2.2k | **AGPL-3.0-only** | 组件代码不能用；但它的 [TTML 歌词库](https://github.com/amll-dev/amll-ttml-db) ★459 是 **CC0-1.0**，数据可用 |
| [MusicFree](https://github.com/maotoumao/MusicFree) ★28.1k | GPL 系 | 插件生态涉及第三方音源，法律与维护风险都高，不建议接 |
| [UnblockNeteaseMusic](https://github.com/UnblockNeteaseMusic/server) ★7.9k | LGPL 系 | 属于「解灰」方案，和现有 `音源兜底方案调研.md` 的结论一致：只做可选服务地址，不默认依赖 |
| essentia.js ★871 | **AGPL-3.0** | BPM/调性分析改用 MIT 的 `web-audio-beat-detector` |
| SoundTouchJS ★312 | LGPL-2.1 | 动态链接可用，但优先用原生 `playbackRate`，别为变调引入复杂度 |
| Navidrome / Feishin | GPL | 只参考 API 与 UX；接 Subsonic 协议不等于复制代码 |

**另外**：不要再「堆音源」。`docs/PLAN.md` 的结论仍然成立——当前病根是体检与回退，不是源少；
新增源只会把「试听片段 / 匹配错歌」的坑铺得更广。

---

## 6. 建议的组合（按你的时间挑）

### 套餐 A · 一天就能听见变化（约 2.5 天）
`LRCLIB 歌词兜底` + `繁简转换` + `睡眠定时` + `分享卡片`
- 不动音频图、不动主进程协议（分享卡片除外），风险最低；
- 用户感知：歌词更全、看得懂、能分享。

### 套餐 B · 发烧友（约 4 天）
`AutoEq 耳机校正` + `播放速度` + `BPM 展示`
- 全部围绕现有 FxChain 与缓存文件，和「音质」定位最契合；
- 需要扩 `fx:verify`。

### 套餐 C · 桌面曲库（约 9–12 天）
`本地音乐库` + `歌手/专辑页` + `迷你播放器`
- 工作量最大，但把 GUAQ 从「在线播放器」补成「桌面音乐应用」；
- 先做本地库 MVP（单目录、500 首），再扩。

### 套餐 D · 社交存在感（约 4 天）
`Discord RPC` + `Last.fm` + `分享卡片`
- 需要外部账号/API Key；默认关闭，隐私说明要写清楚。

### 套餐 E · 视觉实验（约 4 天）
`Butterchurn` + `液态玻璃折射`
- 最「炫」，但和现有玻璃美学有冲突风险；建议做成可选模式，不要改默认视觉。

---

## 7. 如果只做一件事

**先做 AutoEq（1–2 天）**：它小、独立、可量化验证，而且能立刻让「音质」这个卖点变得可感知。
**其次做 LRCLIB（0.5 天）**：它补的是最高频的「这首歌怎么没歌词」问题。
**第三做本地音乐库**：它是桌面播放器真正的护城河，但不要和前两项混在一个版本里做。

---

## 8. 数据源速查（「内容」不只是代码）

| 数据源 | 用途 | 成本 / 许可 | 实测 |
|---|---|---|---|
| [LRCLIB](https://lrclib.net) | 同步歌词兜底 | 免费、无 Key | 晴天 20 条，synced=true |
| [MusicBrainz](https://musicbrainz.org) | 歌手标签 / MBID | 免费，1 req/s | 周杰伦 → rock/pop/mandopop |
| [Cover Art Archive](https://coverartarchive.org) | 专辑封面 | 免费，按 MBID | 需先有 MBID |
| [Radio Browser](https://www.radio-browser.info) | 网络电台 | 免费、无 Key | jazz 搜索正常 |
| [AutoEq](https://github.com/jaakkopasanen/AutoEq) | 耳机校正曲线 | MIT | 数千型号 ParametricEQ |
| [AMLL TTML DB](https://github.com/amll-dev/amll-ttml-db) | 逐词歌词数据 | **CC0-1.0** | 数据可用；渲染组件 AGPL |
| [TheAudioDB](https://www.theaudiodb.com) | 艺人/专辑图 | 免费 Tier | 需申请 Key |
| [Jamendo](https://www.jamendo.com) | 合法免费音乐 | 需 client_id | 可做「自由音乐」源 |
| [Internet Archive](https://archive.org) | 公有领域音频 | 免费 | 适合老唱片/现场 |

---

## 9. 落地前的硬性检查（沿用项目规范）

- 改音频图：`npm run fx:verify` 必须过；接错线不会抛异常，只会「听起来没差别」。
- 改频谱/粒子：`npm run spectrum:verify`。
- 改统计：`npm run stats:verify`；**不许删用户听歌记录**。
- 改日推：`npm run daily:verify`；外部标签只能加分，不能破坏同日可复现与「换一批换血」。
- 改主进程 API：同步 `electron/preload.ts` 的 `GuaqApi` 类型与渲染层调用方；
  不要把 `ipcRenderer` 整体暴露出去。
- 新增网络端点：沿用 `MUSIC_TOKEN` 校验、超时、缓存、失败静默降级；
  新增代理目标必须过 SSRF 校验。
- 提交前：`npm run check`、`npm run lint`、`npm run build`。
