# GUAQ 播放器 Bug 审查报告（v1.1.0）

> 审查依据：`BUG审查提示词.md`。审查基线：commit `2d190be`（v1.1.0）。
> 审查方式：全文精读 + 对 SSRF 判定与 URL 规范化做**运行时实证**（node 探针），并对播放引擎/React 侧做专项复核。
> 当前 `npm run check`（两套 tsconfig）与 `npm run lint` 均 **exit 0** —— 下列缺陷全部绕过 CI 门槛。

> ## ⚠️ 工作区完整性警告（务必先读）
>
> 本报告定稿后，**工作区被本会话之外的另一方修改**：`git status` 显示 23 个源文件改动（+524/−92），
> 并新增了 `src/components/ErrorBoundary.tsx` 与大量 `.probe-*/`、`_*.mjs` 探针产物。这些改动**不是本审查所为**
> （本审查全程只读，仅新增本报告文件）。
>
> 已核实的后果：
> - **本报告第二节（领域 C）引用的行号已失效**：`server/music.ts` 在审计基线为 1112 行，现为 1189 行
>   （`hash=AFFE0BCBDC8F37D6`）。C-3/C-4/C-5 的行号需以实际文件重新定位。
> - **本报告的多条建议已被第三方实现**：P0-1（剥末尾点，`mediaProtocol.ts:86`）、P0-2（`assertPublicTarget`，`server/music.ts:60`）、
>   P1-1（`redirect:'manual'`，`mediaProtocol.ts:287`）、P2-1（kuwo guard ⑤，`server/music.ts:626`）、P2-2（存档逐项校验）、
>   P2-5、P2-8、P2-10、P3-1、P3-2（`release*/`）、以及新增 ErrorBoundary（已接入 `App.tsx:110`）。
> - **两条 P0 仍未被修**（见下方 P0-3/P0-4），且这两条**在审计基线中就已存在**——是本报告初版的漏报，现已补齐。
> - 第三方改动后 `npm run check` 与 `npm run lint` 仍为 **exit 0**（已用 `tsconfig.tsbuildinfo` 删除后全量重跑复核）。
>
> 合并修复前请以工作区实际内容为准，并注意上述改动未经本审查验证。

**统计**：P0 × 4、P1 × 3、P2 × 11、P3 × 9（含 3 条标注「疑似」）。

---

## 一、P0 汇总

| 编号 | 级别 | 位置 | 一句话 |
|------|------|------|--------|
| P0-1 | P0 | `electron/mediaProtocol.ts:84`、`vite.config.ts:65` | 尾点域名 `localhost.`（及 `foo.localhost.`、`localhost%2e`）绕过 `isPrivateHost`，封面代理可访问本机/内网服务 |
| P0-2 | P0 | `electron/mediaProtocol.ts:163`、`vite.config.ts:90` | 只做字面量判段、**不做 DNS 解析后复检**，`127.0.0.1.nip.io` 之类域名可解析到回环地址并放行（DNS rebinding） |
| P0-3 | P0 | `server/music.ts:598`（基线；现 `:531`） | 酷我伪 JSON 按 `'MUSICRID'` 切段，使 `ARTIST`/`DURATION` 取到**下一条记录**的值 → 三重把关被绕过，**会播放另一首歌** |
| P0-4 | P0 | `server/music.ts:1058`（基线；现 `:981`） | `meting.song()` 返回**数组**，`JSON.parse(raw)?.duration` 恒为 `undefined` → 时长回填永远失败，**试听片段体检整体失效**，并额外阻塞取源最多 15s |


## 二、P1 汇总

| 编号 | 级别 | 位置 | 一句话 |
|------|------|------|--------|
| P1-1 | P1 | `electron/mediaProtocol.ts:274`、`electron/musicHost.ts:36`、`vite.config.ts:116` | `net.fetch` / `fetch` 默认 `redirect:'follow'`，公网地址 302 跳内网时**不重新校验**，SSRF 防护可被一跳绕过 |
| P1-2 | P1 | `src/hooks/player/engine.ts:285`、`690-699`、`650-658` | `loadSeq` 只由 `loadAndPlay` 自增，**删空/清空队列不作废在途取源** → 界面「未在播放」却在出声，且该曲失去全部 UI 控制 |
| P1-3 | P1 | `src/hooks/player/engine.ts:578` | 随机模式 `prev()` 回落分支把「洗牌序列中的位置」当队列下标 → 「上一曲」重播当前曲或跳到随机一首 |

## 三、P2 汇总

| 编号 | 级别 | 位置 | 一句话 |
|------|------|------|--------|
| P2-1 | P2 | `server/music.ts:548-555` | 酷我 lane 在「歌手为空 + 时长未知」时退化为纯标题匹配 → 可能播错歌 |
| P2-2 | P2 | `src/hooks/player/persistence.ts:39-45` | 队列/收藏无逐项结构校验（歌单有），存档含 `null` 时 `keyOf` 抛错 → **无 ErrorBoundary → 白屏** |
| P2-3 | P2 | `src/hooks/player/engine.ts:399` | `error` 处理器用**回退前身份**判「是否同一首」→ 单曲队列 + 回退命中 + error 时每 2.6s 无限重试 |
| P2-4 | P2 | `src/hooks/player/engine.ts:104-110` | 自动跳歌延迟期内续播目标被删 → 守卫静默 return，留下 `audio=null` 僵死态，播放键可点但毫无反应 |
| P2-5 | P2 | `src/hooks/player/queueStore.ts:79`、`116` | 幽灵态下删空队列时 `emptied` 恒为 false → 已删曲播完后仍可被手动重播（「已删歌曲复活」的手动版） |
| P2-6 | P2 | `src/hooks/player/engine.ts:488-494`、`648-658`、`675-682`、`692-699` | 四条停播路径都不结算收听计时 → 闲置墙钟被记到上一首，统计时长虚高 |
| P2-7 | P2 | `src/hooks/player/engine.ts:603` | `seek()` 多余的 `markDirty()` 让拖动期间全树重渲（快照不含 `currentTime`，该标脏零收益） |
| P2-8 | P2 | `src/hooks/useGlobalShortcuts.ts:75-80` | 空格键未排除 `BUTTON`，`preventDefault()` 吃掉按钮默认激活 |
| P2-9 | P2 | `src/components/NowPlaying.tsx:161` | 「取源中」期间 `total>0` 但 `audio===null`，进度条可拖、`seek` 被丢弃，起播后回弹到 0 |
| P2-10 | P2 | `src/hooks/useLyricPrefs.ts:27`、`electron/lyricWindow.ts:292-298` | 歌词偏好无字段校验，`offset` 为字符串时 `position + offset` 变拼接 → **歌词高亮与浮窗当前句同时全失效** |
| P2-11 | P2 | `src/components/DesktopLyricBridge.tsx:35-38` | 去重键只含歌词文本，浮窗播放/暂停态不更新 |

## 四、P3 汇总

| 编号 | 级别 | 位置 | 一句话 |
|------|------|------|--------|
| P3-1 | P3 | `src/components/Spectrum.tsx:41-66`、`src/hooks/usePulse.ts:32-41` | 空闲时 rAF 空转：Spectrum 60fps 写 28 个 DOM、usePulse 15Hz 写 CSS 变量，均不收帧 |
| P3-2 | P3 | `.gitignore` | `release2/`（含 87MB exe）未被忽略，有误提交风险 |
| P3-3 | P3 | `vite.config.ts:112-129` | dev 中间件 `/api/audio` 无体积上限、无重定向防护（与另两处代理漂移） |
| P3-4 | P3 | `electron/audioCache.ts:58-63` | id 清洗保留 `%`，与注释「只留字母数字」不符（不构成穿越） |
| P3-5 | P3 | `src/hooks/player/engine.ts:429` | 回退命中后 `trackPlay` 仍记原始平台身份 → 统计页点该条播不了 |
| P3-6 | P3 | `src/hooks/player/engine.ts:462-465` | 单曲循环重播未同步进度通道，进度条在结尾闪停 ≤250ms |
| P3-7 | P3（疑似） | `src/hooks/player/engine.ts:420-440`、`511-526` | `a.play()` 的 `.then/.catch` 缺 `audio !== a` 守卫（同文件另 4 处都有）——影响窗口极窄，见详述 |
| P3-8 | P3（疑似） | `src/hooks/player/analyser.ts:62-88` | `createMediaElementSource` 成功后路由不可撤销，中途抛错会让当前曲永久无声，与 `:31-32` 注释承诺不符 |
| P3-9 | P3（疑似） | `src/hooks/useLyricScroll.ts:38` | `line.offsetTop` 基准为 `.app-main`（`position:relative`）而非滚动容器 → 高亮行恒定偏离中线约 22px |

> **对初版结论的修正（透明度说明）**：本报告初版曾把「`a.play()` 缺守卫」评为 P1。专项复核给出了更严格的时序分析：旧元素的 `play()` 拒绝是**微任务**，而新歌链路要跨 IPC/网络**宏任务**，stale `.catch` 必然先于新歌 `play().then()` 结算并被其覆盖，故实际危害远低于初判 —— **已下调为 P3（疑似）**。同时初版遗漏了 P1-2、P1-3 两条真实功能缺陷，已补入并逐条复核（P1-3 经数值实证）。

---

## 五、逐条详述（P0 / P1）

### P0-1 尾点域名绕过 `isPrivateHost`（SSRF，违反 AGENTS.md 第 5 节禁区 3）

**位置** `electron/mediaProtocol.ts:84`、`vite.config.ts:65`

**原文代码**
```ts
// electron/mediaProtocol.ts:84
  if (ip === 'localhost' || ip.endsWith('.localhost') || ip === '::1' || ip === '0.0.0.0')
    return true
```

**现象** `guaq-media://proxy?url=http://localhost.:<端口>/…` 与 `media:fetch('http://localhost.:…')` 均返回 `200` 与内网内容；vite dev 下 `/api/audio?u=http://localhost.:…` 同样放行。

**触发路径**
1. 渲染层任意 `<img src={guaq.mediaUrl(x)}>` / `guaq.fetchMedia(x)`，`x` 由**上游响应**提供（封面 URL 来自网易云/腾讯/酷狗响应体，不可信）；
2. 取 `x = http://localhost.:8080/admin`；
3. `new URL(x).hostname === 'localhost.'`；
4. `isPrivateHost('localhost.')`：`'localhost.' !== 'localhost'`，`'localhost.'.endsWith('.localhost') === false`，`isIP('localhost.') === 0` → 落到 `return false`；
5. `isAllowedMediaTarget` 返回 `true` → `net.fetch(...)`。

**根因** WHATWG URL 保留末尾点（FQDN 绝对形式），而系统解析器把 `localhost.` 解析为回环。代码只做字面量比较，未剥末尾点。

**实证**（回环 127.0.0.1 上起返回 `SECRET-INTERNAL` 的服务）
```
REACHED   http://localhost.:34568/          status=200 body=SECRET-INTERNAL
REACHED   http://foo.localhost.:34568/      status=200 body=SECRET-INTERNAL
lookup localhost. => {"address":"::1","family":6}
isPrivateHost('localhost.') === false   →  ALLOWED=true
isPrivateHost('localhost%2e') === false →  ALLOWED=true   (URL 规范化为 localhost.)
```
同时确认**已被正确拦下**（无需改动）：`127.0.0.1`、`0x7f.0.0.1`、`0177.0.0.1`、`2130706433`、`[::1]`、`[::ffff:7f00:1]`、`[::ffff:a9fe:a9fe]`、`[fd00::1]`、`[fe80::1]`、`[::]`、`0.0.0.0`、`127.0.0.1.`、`0x7f000001`、`foo.localhost`。

**修复建议**（最小改动，不触碰禁区）
```ts
// electron/mediaProtocol.ts:81 与 vite.config.ts:62
const ip = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
```
只让判定**更严**；公网域名不以 `.` 结尾，不影响任何 CDN 主机名。`vite.config.ts` 的重复副本须同步改。

---

### P0-2 无 DNS 解析后复检 → DNS rebinding 绕过（SSRF）

**位置** `electron/mediaProtocol.ts:154-165`、`vite.config.ts:82-91`

**原文代码**
```ts
// electron/mediaProtocol.ts:162-164
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
  if (isPrivateHost(u.hostname)) return false
  return true
```

**现象** `http://127.0.0.1.nip.io:8080/` 这类「公网域名解析到内网 IP」的地址被判定为合法。

**根因** 校验只作用于**字面量**主机名，与 `net.fetch` 实际使用的**解析结果**之间存在 TOCTOU 断层。攻击者控制 DNS（或用 `nip.io`/`sslip.io` 通配解析）即可「校验时是公网、请求时是内网」。

**实证**
```
REACHED  http://127.0.0.1.nip.io:34568/   status=200 body=SECRET-INTERNAL
lookup 127.0.0.1.nip.io => {"address":"127.0.0.1","family":4}
isPrivateHost('127.0.0.1.nip.io') === false  →  ALLOWED=true
```

**修复建议** 校验通过后、真正 fetch 前用 `node:dns` 的 `lookup(host, { all: true })` 复检，任一地址命中 `isPrivateHost` 即拒绝，并尽量把解析结果**固定**到本次请求。属加强 SSRF 防护，不触碰禁区。

---

### P1-1 重定向不重新校验 → 一跳绕过 SSRF 防护

**位置** `electron/mediaProtocol.ts:274`、`electron/musicHost.ts:36`、`vite.config.ts:116`

**现象** 一个**合法公网**地址（校验全过）返回 `302 Location: http://169.254.169.254/latest/meta-data/` 时，主进程会跟随重定向并把云元数据回给渲染层。

**根因** 三处 fetch 均未传 `redirect` 选项，默认 `'follow'`（`electron.d.ts:18784` 可见 `redirect?: ('follow'|'error'|'manual')`），跟随过程**不经过**任何 `isAllowedMediaTarget` 复检。

**实证**（Node fetch 语义，Electron `net.fetch` 同源实现）
```
default follow  => status=200 finalUrl=http://127.0.0.1:34570/ body=SECRET-INTERNAL
manual          => status=302 location=http://127.0.0.1:34570/
```

**修复建议** 三处统一 `{ redirect: 'manual' }`（或 `'error'`）；确需跟随时对每一跳 `Location` 重新校验。封面 CDN 正常不跨站重定向，改为 `manual` 对功能影响极小。属加强 SSRF 防护，不触碰禁区。

---

### P0-3 酷我候选分段错位 → 三重把关失效，**返回并播放另一首歌** ✅ 已修复

> **修复状态（2026-10-16 复核后修复）**：已改 `server/music.ts` 的切段锚点 `'MUSICRID'` → `'AARTIST'`，并就地重写注释。复核时对**本节的字段顺序描述与错位方向做了修正**（见下方「根因」与「⚠️ 与本节初版的分歧」）。详见 `docs/实施记录.md` 的「追加：修复酷我 lane 分段错位」。`npm run check` + `npm run lint` 均 exit 0。

**位置** `server/music.ts:598`（审计基线行号；工作区现为 `:609`），受害代码 `:606-608`、`:615-622`

**原文代码**
```ts
597:     // 伪 JSON：按 'MUSICRID' 切段，每段即一条记录
598:     const chunks = text.split(/(?='MUSICRID':)/).slice(1)
```
```ts
606:       const rawName = kuwoField(c, 'NAME')
607:       const rid = kuwoField(c, 'MUSICRID').replace(/^MUSIC_/, '')
608:       const dur = Number(kuwoField(c, 'DURATION')) || 0
```

**根因（已按实测修正）** 酷我 `r.s` 的记录内字段顺序实测为 `NAME …(约 90 个字段)… AARTIST → ALBUM → ALBUMID → ARTIST → ARTISTID → … → DURATION → … → MUSICRID …`，即 **`MUSICRID` 落在记录的末尾，`ARTIST`/`DURATION` 在它之前**。以 `'MUSICRID'` 为界切段后，每段从「**下一条**记录的 `MUSICRID`」开始，段内只含下一条的 `MUSICRID`，却带着**上一条**的 `NAME`/`ARTIST`/`DURATION`。`kuwoField` 取首个匹配，于是每条记录的歌手与时长都读成了**上一条**的值——整条记录错位一格。（初版此处写作「取到下一条的值」，方向相反；实测取到的是上一条。结论「三重把关被绕过、会播错歌」不变。）

**实测证据（复核时独立复现，非转述）** 对 `晴天 周杰伦`（rn=10）真实响应，段内字段偏移量：
```
按 'AARTIST' 切（新）: ARTIST@51  DURATION@186  MUSICRID@500   ← MUSICRID 在末尾，印证字段顺序
```
```
按代码切法（'MUSICRID'）的配对：
  chunk[0] NAME=晴天 (KTV版伴奏)  ARTIST=周杰伦&五月天  DUR=787  RID=MUSIC_51685512
按 AARTIST 切法的配对（实际修复）：
  alt[0]   NAME=晴天 (KTV版伴奏)  ARTIST=周杰伦        DUR=269  RID=MUSIC_51685512
```
即：`rid=51685512` 的**真实**歌手/时长是「周杰伦 / 269s」，而代码取到的是**上一条**记录的「周杰伦&五月天 / 787s」。

**触发路径** 搜索 `晴天 周杰伦` → 前置 lane 全失败（版权受限曲常态）→ 进入 kuwo lane → `kuwoUrl('晴天','周杰伦',269)` → 某条**翻唱**（真实 329s、歌手「青崖」）因把关用到的是**上一条**记录的 `ARTIST=周杰伦`、`DURATION=261`，使 ①标题归一化相等 ②无黑名单词 ③歌手交集命中 ④`|261-269|=8 ≤ 13` **全部通过** → 返回该翻唱的直链并落地播放。另一面则是「该命中不命中」：真实 269s 的 `晴天` 被读成 787s，超出容差被误杀，使 lane 大面积失效。

**为什么是 P0** 这正是该 lane 注释明令禁止的后果 —— `server/music.ts:498` 原文：「直接取首条 = **播错歌**，比「取不到源」严重得多」。错位把「三重把关」退化成「标题归一化 + 上一条记录的歌手/时长」。

**修复（已落地）** 按真实记录边界切段：`text.split(/(?='AARTIST':)/).slice(1)`。`AARTIST` 在每条记录里都出现、且紧邻 `ARTIST` 之前，以它为锚点即可让 `NAME`/`ARTIST`/`DURATION`/`MUSICRID` 全部落在**同一条**记录内。段内字段读取、三重把关逻辑、容差、黑名单均未改动。
- 备选（未采用）：先解析 `abslist` 数组再遍历，同样能保证字段与 `MUSICRID` 同属一条；但改动面更大，且 `AARTIST` 锚点已实测有效。
- 降级安全：若上游哪天去掉 `AARTIST`，`split` 得空数组 → 返回空候选 → 静默降级到 `netease-alt`，不会误放行。

---

### P0-4 时长回填取错层级 → **试听片段体检整体失效** + 取源最多多等 15s

**位置** `server/music.ts:1058`（审计基线行号；工作区现为 `:981`），上下文 `:1054-1062`

**原文代码**
```ts
1054:     const durationPromise = durationSec
1055:       ? Promise.resolve(durationSec)
1056:       : withTimeout(meting.song(id))
1057:           .then((raw) => {
1058:             const d = Number((JSON.parse(raw) as Record<string, unknown>)?.duration || 0)
1059:             return Number.isFinite(d) && d > 0 ? d : 0
1060:           })
1061:           .catch(() => 0)
1062:     if (!durationSec) durationSec = await durationPromise
```

**根因** `meting.song(id)` 经 `patchNetease` 的 `format` 后返回的是 **JSON 数组**（`@meting/core` 的 `cleanData` 对 `format:'songs'` 必然 `map` 成数组）。`JSON.parse(raw)?.duration` 在数组上恒为 `undefined` → `d = 0`。

**实测证据（本审查独立复现）**
```
meting.song('347230') raw = [{"id":347230,"name":"海阔天空","artist":["Beyond"],"duration":326,"source":"netease"}]
typeof JSON.parse = ARRAY (len 1)
JSON.parse(raw)?.duration            => 0     <-- 现状（错）
(Array.isArray(p)?p[0]:p)?.duration  => 326   <-- 修复后（对）
```

**触发路径** `src/lib/musicApi.ts:107` 发送 `duration: String(song.duration || 0)`。当 `Song.duration` 为 `undefined`（队列/收藏/部分搜索结果，`types.ts:24` 该字段可选）时发送 `'0'` → 服务端 `durationSec = 0` → 走回填分支 → 恒得 0。

**后果一：体检整体失效（「宁漏不误」被反向破坏）**
`durationSec = 0` 时 `isPreviewSize` 在基线 `:733` 直接放行（`if (!durationSec || durationSec <= 0) return false`），`isPreviewClip` 同理。于是**所有候选的试听片段判定全部关闭**，`acceptCandidate` 一律返回首个候选，`previewRejected` 恒为 0，`reason:'preview-only'` 永不触发。用户看到「试听片段当完整音频播了十几秒后自然结束」—— 正是 AGENTS.md 6.1 要修的现象。注意这与设计初衷不同：设计是「无法标定时放行」，这里是**本可标定却因解析 bug 拿不到时长**。

**后果二：取源被阻塞最多 15s** `:1062` 的 `await durationPromise` 位于 lanes 循环之前；`withTimeout` 上限 `METING_TIMEOUT_MS = 15_000`。时长缺失时第一轮体检的循环起点被推迟最多 15s，且该等待因解析 bug 毫无收益（结果必为 0）。

**修复建议**（不触碰禁区）
```ts
const parsed = JSON.parse(raw) as unknown
const first = Array.isArray(parsed) ? parsed[0] : parsed
const d = Number((first as Record<string, unknown> | undefined)?.duration || 0)
```
并可考虑把该 `await` 下移到「轮到需要时长的 lane 之前」，避免无收益阻塞（并发结构微调，建议 Lead 确认）。

---

### P1-2 在途取源不被「删空队列」作废 → 空队列下偷偷出声

**位置** `src/hooks/player/engine.ts:285`、`:325/:331/:341`、`:343-345`、`:381-384`、`:422-434`；对照 `:690-699`、`:673-682`、`:650-658`

**原文代码**
```ts
285	  const seq = ++playerState.loadSeq
```
```ts
690	  if (!removingCurrent || !emptied) return
691	  // 移空了：停下（续播目标已由数据层清空）
692	  stopAudio()
693	  playerState.currentSong = null
694	  playerState.playing = false
```

**现象** 队列被删空后，界面显示「未在播放」、播放/暂停键变灰（`NowPlaying.tsx:209` 的 `disabled={!currentSong}`），但**音箱里在放那首歌**。`next()/prev()` 因 `!playerState.currentSong` 直接 return，该曲完全失去 UI 控制（只能靠空格键的 `toggle()`）。

**触发路径**（取源实测 1.8~2.7s，窗口很宽）
1. 队列只有 1 首 A，点 A 播放 → `loadAndPlay(A, undefined, true)`，同步段设 `loadingUrlId=A.id`、`currentSong=A`，随后卡在 `:322` 的 `await`；
2. 取源未返回前，在队列页多选 A 并删除 → `removeManyFromQueue(['netease:A'])` → `removingCurrent=true`、队列空 → `emptied=true` → 走 `:690-699`：`stopAudio()`、`currentSong=null`、`playing=false`；
3. 取源返回：`:325` 校验**通过**（`loadSeq` 无人改动）→ `:381` `new Audio(...)` → `:422` `a.play()` → `:424` `playing = true`。

**根因** `loadSeq` 的语义是「作废过期取源」，但只有 `loadAndPlay` 自增它。所有「复位/停播」入口（两个 emptied 分支、`clearQueue`）都不自增，因此第 2 步已把状态清成「无歌」，第 3 步仍认为自己是唯一有效的一轮。`clearQueue`（`:650-658`）有同样的洞（当前无 UI 调用方）。

**修复建议** 抽 `invalidateLoad()`（`++playerState.loadSeq`），在 `clearQueue` 与两个 emptied 分支调用；或在 `:343` 前追加「队列里已无此歌则整体作废」校验。

---

### P1-3 随机模式 `prev()` 回落分支用「位置」当「队列下标」

**位置** `src/hooks/player/engine.ts:572-579`

**原文代码**
```ts
572	        if (playerState.shuffleOrder.length !== q.length) buildShuffleOrder()
573	        const curIdx = q.findIndex((s) => sameSong(s, playerState.currentSong))
574	        const pos = curIdx === -1 ? -1 : playerState.shuffleOrder.indexOf(curIdx)
575	        if (pos === -1) {
576	          target = q[shufflePickIndex()]
577	        } else {
578	          target = q[(pos - 1 + playerState.shuffleOrder.length) % playerState.shuffleOrder.length]
579	        }
```
对照 `next()` 侧的正确写法（`:194-195`）：
```ts
194	  if (pos !== -1 && pos < playerState.shuffleOrder.length - 1)
195	    return playerState.shuffleOrder[pos + 1]
```

**现象** 随机模式「上一曲」不回到洗牌序列里的上一首，而是跳到 `q[位置]` —— 与当前曲无关的随机歌曲；若位置恰为末位，`target` 就是**当前曲本身**，表现为「点上一曲 → 这首歌从头重播」。

**触发路径**（必现，且是首次按上一曲的常见场景）
1. 队列 `[A,B,C]`，点 C 播放（manual → `resetShuffleForManual()`，`:154-170` 清空 `shuffleHistory`、`shuffleOrder=[2,0,1]`）；
2. 按「上一曲」→ `popHistoryTarget()` 返回 null（历史为空）→ 进回落分支：`curIdx=2`、`pos=0` → `target = q[(0-1+3)%3] = q[2] = C` → C 重播。

**实证**（数值复现，队列 `[A,B,C]`、`shuffleOrder=[2,0,1]`）
```
pos = 0
engine.ts:578  target = q[2] = C        ← 现状：重播当前曲
修复后         target = q[shuffleOrder[2]] = q[1] = B   ← 正确
```

**根因** `pos` 是「当前曲在 `shuffleOrder` 里的**位置**」，取上一首必须再经一层 `shuffleOrder[...]` 映射回队列下标。`:578` 漏了这层。历史栈被 `popHistoryTarget()` 逐条弹出消耗，按几次上一曲就会进入该分支，故非罕见路径。

**修复建议**
```ts
const prevPos = (pos - 1 + playerState.shuffleOrder.length) % playerState.shuffleOrder.length
target = q[playerState.shuffleOrder[prevPos]]
```

---

## 六、逐条详述（P2）

### P2-1 酷我 lane 在「歌手为空 + 时长未知」时退化为仅标题匹配 → 可能播错歌

**位置** `server/music.ts:548-555`

**原文代码**
```ts
      // ③ 歌手：有交集即可（酷我常带合唱者，如「周杰伦&五月天」）
      if (wantArtists.size > 0) {
        const got = kuwoArtists(kuwoField(c, 'ARTIST'))
        let inter = false
        for (const a of got) if (wantArtists.has(a)) { inter = true; break }
        if (!inter) continue
      }
      // ④ 时长：必须接近。时长未知时跳过（此时已由 ①③ 双重把关）
      if (durationSec > 0 && Math.abs(dur - durationSec) > tol) continue
```

**现象** 「歌手串为空 **且** 请求未带 duration」时 ③④ 同时被跳过，只剩 ① 标题归一化相等 + ② 黑名单过滤。而 `kuwoNormTitle`（`:475-480`）剥掉所有括号内容并只保留字母数字，因此「原曲」与「不带黑名单词的翻唱/现场/异名重传」会归一化成同一字符串 → 直接播错歌。提示词明确：**返回错歌比取不到源严重得多**。

**触发路径**（可达）统计页点击播放重建曲目，`src/components/StatsPage.tsx:98`：
```ts
    return { id, source, name: e.name, artists: e.artist }
```
重建出的 `Song` **没有 duration**；`musicApi.fetchSongUrl` 随即传 `duration: song.duration ?? 0` → `0`。若该曲上游本就无歌手信息（`s.artist ?? []` 为空 → `artists === ''`），三重把关只剩一重。酷我 lane 恰是「网易云系全失败」时的兜底，而版权受限曲最易缺元数据。

**根因** 注释「时长未知时跳过（此时已由 ①③ 双重把关）」的前提在 `wantArtists.size === 0` 时不成立。

**修复建议**
```ts
      const hasArtistGate = wantArtists.size > 0
      const hasDurGate = durationSec > 0
      if (!hasArtistGate && !hasDurGate) continue
```
属取源策略收紧，**不触碰**禁区 2 中受保护的 token 校验与 `isPreviewSize` 体检逻辑。

---

### P2-2 存档逐项校验缺失 → 单项 `null` 即白屏

**位置** `src/hooks/player/persistence.ts:39-45`（对照 `:47-54` 的歌单校验）

**原文代码**
```ts
export function loadQueue(): Song[] {
  return loadList<Song>(LS_QUEUE)
}

export function loadFavorites(): Song[] {
  return loadList<Song>(LS_FAVORITES)
}
```

**现象** `guaq.queue` / `guaq.favorites` / 某歌单 `songs` 里出现 `null` 等非法元素时，进队列页或播放页整页崩成**白屏**（全仓无 ErrorBoundary，已检索确认）；若上次停在队列页（`App.tsx:19` 持久化 `guaq.view`）则**启动即白屏**。

**触发路径** DevTools 执行 `localStorage.setItem('guaq.queue','[null]')` → 刷新或切到队列标签。

**根因** `loadList` 只校验「是 JSON、是数组」（`:17-28`），队列与收藏未传 `isValid`；渲染期逐元素调 `keyOf`（`types.ts:36-38` `${song.source ?? 'netease'}:${song.id}`），对 `null` 取 `.source` 抛 TypeError。崩溃点例：`Sidebar.tsx:167` `const checked = selected.has(keyOf(s))`（不受 `currentSong` 保护，进队列页必执行）。`loadPlaylists` 也只校验到 `Array.isArray(it.songs)`（`:51`），不校验 `songs` 元素，`LikesPage.tsx:219` / `StatsPage.tsx:85` 同样会崩。

**修复建议** 给 `loadQueue`/`loadFavorites` 传元素校验（对象 + `id` 为 `number|string` + `name` 为 `string`），并让 `loadPlaylists` 同时过滤 `songs` 内元素。属禁区 6 之外的小修，与 `useAppearance` 的既有逐字段校验风格一致。

---

### P2-3 `error` 处理器用回退前身份判重 → 单曲队列无限重试

**位置** `src/hooks/player/engine.ts:397-399`（身份替换在 `:332-338`）

**原文代码**
```ts
397	    const target =
398	      postponed && playerState.queue.some((q) => sameSong(q, postponed)) ? postponed : pickNext()
399	    if (target && !sameSong(target, song)) scheduleAutoPlay(target)
```
```ts
332	  if (resolved.hit) {
336	    playerState.queue = playerState.queue.map((q) => (sameSong(q, song) ? resolved.hit! : q))
338	    playerState.currentSong = resolved.hit
```

**现象** 某首歌反复自动重试，每约 2.6s 一次，日志不断出现 `audio error 事件(加载失败)`，用户永远看不到 `音频加载失败，重试或换个歌`。

**触发路径**
1. 队列只有 1 首 A，首选平台无源、回退命中 tencent → `:336-338` 把队列与 `currentSong` 换成回退身份；
2. 该音频加载失败（本地缓存被限额清理 → `guaq-media://local` 404，或文件截断）→ `error` 事件；
3. `:391` 守卫通过 → `postponed` 为 null → `pickNext()`：队列长度 1 → 返回 `q[0]` = **回退身份的 A**；
4. `:399` `sameSong(回退身份A, 原始身份song)` → key 不同（`tencent:X` vs `netease:1`）→ 判为「不是同一首」→ `scheduleAutoPlay(A)` → 死循环。

**根因** 闭包变量 `song` 是**回退前的原始身份**，而 `currentSong`/队列已被换成回退身份；判重对象用错了。

**修复建议** 改用当前身份判重：`const cur = playerState.currentSong; if (target && !sameSong(target, cur)) scheduleAutoPlay(target)`。

---

### P2-4 自动跳歌被「延迟期内删目标」取消 → 播放键变哑键

**位置** `src/hooks/player/engine.ts:104-110`、`:355-376`、`:511-512`

**原文代码**
```ts
104	  autoDelayTimer = setTimeout(() => {
105	    autoDelayTimer = null
108	    if (!playerState.queue.some((q) => sameSong(q, song))) return
109	    loadAndPlay(song)
110	  }, AUTO_FALLBACK_DELAY_MS)
```
```ts
511	export function play() {
512	  if (!audio) return
```

**现象** 界面留着「《A》…已跳过」提示，`currentSong` 仍是 A，播放键**可点但完全无反应**（既不报错也不出声），必须另点一首歌才能恢复。

**触发路径**
1. 队列 `[A,B]`，A 取源失败 → `:352` 记录、`:369` 设 notice、`:371` `scheduleAutoPlay(B)`；
2. 2.6s 延迟内把 B 从队列删掉 → `removeManyFromQueue(['B'])` → `removingCurrent=false` → `:690` 早退，不复位；
3. 定时器到点：`:108` 发现 B 已不在队列 → **静默 return**；
4. 终态：`currentSong=A`、`audio=null`（`:290` 已 dispose 且此后未建 Audio）、`playing=false`、`error=''`。点播放键 → `play()` → `:512 if (!audio) return`，无任何反馈。

**根因** `:108` 的守卫只解决「不复活已删歌」，未处理「本轮自动跳歌就此作废」的收尾 —— 既不设 error、也不复位/重试。

**修复建议** `return` 前补 `playerState.error = FAILURE_TEXT[...]`（或 `currentSong=null` + 提示）；`play()` 对 `!audio && currentSong` 走一次 `loadAndPlay(currentSong)` 重试。

---

### P2-5 `removingCurrent=false` 时 `emptied` 恒 false → 幽灵曲播完后可被重播

**位置** `src/hooks/player/queueStore.ts:79`、`:116`；`src/hooks/player/engine.ts:486-494`

**原文代码**
```ts
79	  if (!removingCurrent) return { removingCurrent: false, emptied: false }
80	  if (playerState.queue.length === 0) {
```

**现象** 删掉当前曲、再删光其余曲后，当前曲按设计播完；但播完后界面**仍把这首已删曲显示为当前曲**（队列已空，`Sidebar.tsx:137` 的幽灵提示还在），按播放键会重播并再次计入播放次数 —— 「已删歌曲复活」的手动版。

**触发路径**
1. 队列 `[A,B]`，播 A；
2. 删 A → `removingCurrent=true`、队列 `[B]` → `pendingNext=B`（`queueStore.ts:90-92`）；
3. A 播完前删 B → 此时 `currentSong=A` 已不在队列 → `removingCurrent=false` → **`:116` 直接返回 `emptied:false`**，尽管 `queue.length===0`；引擎 `:690` 因 `!emptied` 早退，不停播不复位；
4. A 播完 → `ended`：`pickNext()` 因 `q.length===0` 返回 null（`:211`）→ `:488` 只把 `playing=false`、`currentTime=0`，**`currentSong` 与 `audio` 仍是 A**；
5. 点播放键 → `play()` → `audio.play()`，A 从头重播。

**根因** `emptied` 只在「删的是当前曲」分支里计算，而「当前曲已是幽灵态」时删空队列同样需要停播/复位。`queueStore.ts:81` 的注释「移空了…由壳层完成」在这条路径上永不执行。

**修复建议** 把 `if (playerState.queue.length === 0)` 判定提到 `if (!removingCurrent)` 之前（两个函数各一处），队列空时一律返回 `emptied: true`；`ended` 的无目标分支在队列为空时补 `stopAudio()` + `currentSong=null`。

---

### P2-6 停播路径不结收听计时 → 统计时长被闲置墙钟灌水

**位置** `src/hooks/player/engine.ts:488-494`、`:648-658`、`:675-682`、`:692-699`（缺调用），`:305`（唯一结算点）；`src/lib/playStats.ts:158-171`、`:185-190`

**原文代码**
```ts
488	    else {
489	      playerState.playing = false
490	      playerState.currentTime = 0
491	      markDirty()
```
```ts
185	export function stopTrack(): void {
186	  if (!active) return
188	  if (!active.paused) settleActive()
189	  active = null
190	}
```

**现象** 统计页「今日已听 / 累计收听 / 时段地图」把「歌早就停了、人去干别的」的时间算进上一首。例：听 A 3 分钟 → A 自然播完（界面停在 0:00）→ 挂着 1 小时 → 点 B 播放，A 的 `seconds` 会 +63 分钟。

**触发路径**
- A 播完且队列无后续（`:487` target 为 null → `:488` 分支不调 `stopTrack/pauseTrack`）→ 闲置任意时长 → 点任意歌 → `loadAndPlay` 的 `:305 stopTrack()` 结算 `Date.now()-active.start`，把闲置时长全记给 A；
- 队列页多选删光（emptied → `:692 stopAudio()`）或 `clearQueue`（`:648`）同样不结算。
- `pause()` 之所以无此问题，是因为 `:534 pauseTrack()` 置 `active.paused`，使后续 `stopTrack` 走 `:188` 短路。

**根因** `active` 只在 `pause()` 与 `loadAndPlay` 里收口；「音频已停但没有 pause」的四个分支漏调 `stopTrack()`。

**修复建议** 在 `:488` 的 else 分支、`clearQueue`、两个 emptied 分支各补一次 `stopTrack()`（这些分支音频确已停止，结算语义正确）。

---

### P2-7 `seek()` 错用 `markDirty()` → 拖动期间全树重渲

**位置** `src/hooks/player/engine.ts:597-606`

**原文代码**
```ts
export function seek(t: number) {
  if (!Number.isFinite(t)) return
  if (audio) audio.currentTime = t
  playerState.currentTime = t
  markDirty()
  // 拖动进度条后必须立刻推一次进度，否则进度条会回弹到拖动前的位置
  markPosition()
}
```

**现象** 拖动进度条（`Scrubber.tsx:100-102` 每次 pointermove 都 `onChange`）或长按 ←/→ 时，整页（TitleBar / GuaqBackground / SpectrumWave / DesktopLyricBridge / 各页面）以指针频率重渲，低配机掉帧。

**触发路径** 播放歌曲 → 按住进度条拖动 → DevTools Performance 观察每次 pointermove 的整树 commit。

**根因** `markDirty` → `emit()` 无条件 `snapshot = makeSnapshot()`（`usePlayer.ts:141`）生成新对象，`useSyncExternalStore` 见引用变化即重渲所有订阅方；而 `Snapshot`（`usePlayer.ts:61-74`）**根本不含 `currentTime`**，`seek` 也没改任何快照字段 → 该标脏零收益；紧随的 `markPosition()`（`usePlayer.ts:150-153`）已同步 `positionSnapshot`。

**修复建议** 删掉 `engine.ts:603` 的 `markDirty()`。属性能修复，无行为变化。

---

### P2-8 空格键吃掉按钮默认激活

**位置** `src/hooks/useGlobalShortcuts.ts:75-80`

**原文代码**
```ts
        case ' ':
        case 'Spacebar':
          if (combo) return
          e.preventDefault()
          toggle()
          break
```

**现象** Tab 到任意按钮后按空格，按钮不响应，改为切换播放/暂停（正在播放则突然暂停）；Enter 正常。

**触发路径** Tab 到标题栏「搜索」标签 → 空格 → 视图不切换；播放中则播放被暂停。模式按钮同理。

**根因** 让位白名单（`:61-68`）只含 INPUT/TEXTAREA/isContentEditable/role=slider，未覆盖「自带默认激活行为」的 button；button 的空格激活在 keyup，keydown 被 `preventDefault()` 后即被抑制。附带：`Sidebar.tsx:181-187`、`LikesPage.tsx:228-233` 行内已处理 `e.key === ' '` 激活，冒泡到 window 又被 `toggle()` 处理一次（当前因 `loadAndPlay` 已把 audio 置空而侥幸为 no-op）。

**修复建议** 让位条件加入 `el.tagName === 'BUTTON'`（或 `el.closest('button,[role="button"]')`）。

---

### P2-9 「取源中」拖进度条，seek 丢失并回弹

**位置** `src/components/NowPlaying.tsx:161`（配合 `engine.ts:309`、`:448`、`:601`）

**原文代码**
```tsx
              disabled={total <= 0}
              onChange={(v) => seek(v * total)}
```

**现象** 点新歌后在「取源中…」期间拖进度条，滑块跟手到位，音频起播瞬间弹回 0:00 并从 0 秒播。

**触发路径** 搜索页点一首有 duration 的歌 → 立刻拖进度条到中段 → 等起播。

**根因** `disabled` 只判 `total<=0`，而 duration 在取源前已写入声明时长（`engine.ts:309` `playerState.duration = song.duration ?? 0`），故整个取源窗口 `total>0`、可交互；但 `disposeAudio()` 已把 `audio` 置空，`seek` 的赋值被 `engine.ts:601 if (audio)` 挡下，只写了 `playerState.currentTime`（滑块先动）；新 `<audio>` 起播后 `timeupdate`（`:448`）覆盖回 0。

**修复建议** `disabled={total <= 0 || loadingUrlId !== null}`（`loading` 已在同文件 `:88` 算好），或 `audio===null` 时不写 `playerState.currentTime`。

---

### P2-10 歌词偏好无字段校验 → 歌词高亮与浮窗当前句同时全失效

**位置** `src/hooks/useLyricPrefs.ts:27`、`electron/lyricWindow.ts:292-298`

**原文代码**
```ts
// useLyricPrefs.ts:27
    if (raw) return { ...defaultLyricPrefs(), ...JSON.parse(raw) }
```

**现象** 应用内歌词**永不整行高亮**（`active` 恒 -1），桌面歌词浮窗也不显示当前句。

**触发路径** `localStorage.setItem('guaq.lyricPrefs', JSON.stringify({offset:"0.5"}))` → 刷新 → 播放有歌词的歌。

**根因** `offset` 无数值校验；`NowPlaying.tsx:80` `const adjusted = position + lyricPrefs.offset` 变成**字符串拼接**，`lib/lyrics.ts:10-13` 的 `times[i] <= t` 字符串比较恒 false；`DesktopLyricBridge.tsx:22` 同样拼接，浮窗当前句恒空。脏值还被 `applyLyricPrefs`（`:64-73`）回写持久化，**不自愈**。主进程 `lyric:prefs` 也是无条件展开合并。对照 `useAppearance.ts:41-46` 是逐字段白名单校验，两处标准不一致。

**修复建议** `loadLyricPrefs` 对 `offset`/`fontSize` 做 `Number.isFinite` 并夹范围、`mode` 做枚举校验（照抄 `useAppearance`）；主进程侧同样收敛。

---

### P2-11 桌面歌词浮窗的播放/暂停态不会更新

**位置** `src/components/DesktopLyricBridge.tsx:35-38`

**原文代码**
```tsx
      const payload: GuaqLyricPayload = {
        prev: idx > 0 ? lyrics[idx - 1].text : '',
        line: cur,
        next: idx >= 0 && idx < lyrics.length - 1 ? lyrics[idx + 1].text : '',
        playing,
      }
      if (cur !== lyricSent.current) {
        lyricSent.current = cur
        window.guaq!.lyricSet(payload)
      }
```

**现象** 无「当前句」时（前奏 / seek 到首句前 / 该歌暂无歌词）浮窗显示 `…`，此后暂停仍停在 `…`，不回「桌面歌词」。

**触发路径** 播放前奏较长的歌 → 首句出现前点暂停 → 浮窗文案不变。

**根因** payload 含 `playing`，但去重只比较 `cur`；`playing` 变化时 effect 会重跑（`:52` 依赖含 `playing`）却提前不发 IPC。`playing` 在浮窗侧仅用于空句兜底：`lyricWindow.ts:182` `fill('cur', d.line || '', 'cur', d.playing ? '…' : '桌面歌词')`。

**修复建议** 去重键扩为 `${cur}\u0000${playing}`（或直接无条件推送 —— 浮窗侧 `fitIfChanged` 已做文本级去重，`lyricWindow.ts:157-162`）。

---

## 七、逐条详述（P3）

### P3-1 空闲时 rAF 空转：`Spectrum` 永不收帧、`usePulse` 反复写同一值

**位置** `src/components/Spectrum.tsx:41-66`、`src/hooks/usePulse.ts:32-41`

**原文代码**
```ts
    const tick = () => {
      if (reduced) return // 已停：不再自调度
      const box = ref.current
      if (box) {
        ...
        for (let i = 0; i < els.length; i++) {
          if (isPlaying && levels[i] > 0.04) {
            els[i].style.height = `${6 + Math.round(54 * levels[i])}px`
          } else {
            els[i].style.height = `${IDLE_H}px`     // ← 未播放时每帧仍写 28 个 DOM
          }
        }
      }
      raf = requestAnimationFrame(tick)              // ← 无条件自调度，永不收帧
    }
```

**现象** 未播放（含启动后一直没播）时，该组件仍以 60fps 空转并每帧写 28 个元素的 `style.height`；笔记本表现为持续 CPU 占用与耗电，与「频谱不进 React 状态、按需驱动」的约定相悖。

**触发路径** 进入「正在播放」页（`NowPlaying.tsx:121` 渲染 `<Spectrum />`），不播放任何歌曲即可复现。

**根因** `tick` 只在 `reduced` 时返回，没有「包络已落净且未播放 → 停止自调度」的收帧条件。同项目 `SpectrumWave` 已修过完全相同的缺陷，其注释明确写着「暂停后包络回落到 0 即**停止 rAF**，不留空转（此前会一直重绘）」（`SpectrumWave.tsx:18`、`:145-154`），但 `Spectrum.tsx` 未同步该修复。

**修复建议** 照搬 SpectrumWave 的收帧写法：
```ts
    const stillAnimating = () => playerState.playing || levels.some((v) => v > 0.001)
    const tick = () => {
      if (reduced) return
      ...渲染...
      if (!stillAnimating()) { raf = 0; return }
      raf = requestAnimationFrame(tick)
    }
```
需从 `state` 读 `playing`（`readSpectrumBars` 已依赖 `playerState`，不新增 React 订阅）。纯性能修复，视觉行为不变。

**同类问题（`usePulse`）** `src/hooks/usePulse.ts:32-41` 的 `tick` 同样无条件自调度：`readEnergy()` 未播放时恒返回 0，`pulse.current` 收敛到 0 后仍以约 15Hz 反复 `setProperty('--guaq-pulse','0.000')`。影响面小于 Spectrum（单变量、15Hz），修法一致。

---

### P3-2 `release2/` 未被 `.gitignore` 覆盖（禁区 9 相邻风险）

**位置** `.gitignore`（仅列出 `release/`）

**现象** `git status --porcelain` 显示 `?? release2/`，其中含 `GUAQ-1.1.0.exe`（87,486,293 字节）、`win-unpacked/`、`builder-debug.yml`、`latest.yml`。一旦 `git add -A` 就会提交进仓库。

**根因** `.gitignore` 只写死 `release/`，而本机存在第二个 electron-builder 输出目录 `release2/`（`package.json` 的 `build.directories.output` 是 `release`，`release2/` 属额外产出）。

**修复建议** `.gitignore` 增加 `release*/`（或 `release2/`）。属禁区 9 的维护性修复，不触碰代码逻辑。

---

### P3-3 dev 中间件 `/api/audio` 无体积上限、无重定向防护

**位置** `vite.config.ts:112-129`

**现象** 该代理把 `upstream.body` 直接 `pipe(res)`，既无 `readBodyCapped` 那样的字节上限（对比 `mediaProtocol.ts:277` 与 `musicHost.ts:38` 都施加了 `MAX_PROXY_BYTES`），也无 `redirect` 约束（见 P1-1），且不校验 `Content-Type`。

**触发路径** 仅 `npm run dev` 下的 vite 中间件存在（生产渲染层走 IPC，不暴露 HTTP 端点），影响面限于开发环境。

**根因** 代理实现漂移：另两处已加固体积与地址校验，`/api/audio` 未同步。

**修复建议** dev 代理复用 `isAllowedProxyTarget` 的同时加 `redirect:'manual'`；音频直链可保留流式，但应显式拒绝 `text/html` 与超大 `Content-Length`。仅改 dev 路径。

---

### P3-4 `audioCachePath` 的 id 清洗保留了 `%`，与注释所述不一致

**位置** `electron/audioCache.ts:58-63`

**原文代码**
```ts
  const safe =
    String(id)
      .toLowerCase()
      .replace(/[^a-z0-9%]/g, '') || '0'
```
注释（`:57`）写的是「统一清洗为『小写字母 + 数字』」，实际白名单多了一个 `%`。

**现象/影响** **不构成路径穿越**（`.` 被剔除，`%2e%2e%2f` 只会成为字面文件名片段，且 `localAudioAllowed` 另有 `base + sep` 前缀校验与 `.mp3` 后缀校验），故仅为注释与实现不符；但保留 URL 编码字符是无谓的攻击面扩张。

**修复建议** 去掉 `%`：`.replace(/[^a-z0-9]/g, '')`，并同步注释。属收紧，不影响既有缓存命中（合法平台 id 本就不含 `%`）。

---

### P3-5 回退命中后播放统计仍记原始平台身份

**位置** `src/hooks/player/engine.ts:429`（对照 `:336-338` 的身份替换）

**原文代码**
```ts
429	      trackPlay({ key: keyOf(song), name: song.name, artist: song.artists ?? '' })
```

**现象** 回退命中（如网易云无源、QQ 有源）时，统计项主键写成 `netease:1`，而队列/`currentSong` 是 `tencent:X`。统计页 `StatsPage.tsx:82-85` 的 `lookup(key)` 先查队列/收藏/歌单，命中不到就 `rebuild(e)`（`:91-99`）用 `netease:1` 重建 Song → 点该条统计播放时会重新走那条**没有音源**的平台 → 播不了。

**触发路径** 任一走回退命中并成功出声的歌曲 → 打开统计页 → 点该曲条目。

**根因** `:429` 用回退前闭包身份；同文件 `:466-474`（单曲循环重播）用的是 `playerState.currentSong`，两处口径不一致。

**修复建议** `:429` 改用 `playerState.currentSong ?? song` 取 key/name/artist。

---

### P3-6 单曲循环重播不同步进度通道

**位置** `src/hooks/player/engine.ts:462-465`

**原文代码**
```ts
    if (!postponed && !randomize && playerState.mode === 'loop' && audio) {
      // 单曲循环重播：本次从头重新播放算又一次播放，计入统计（force 重计次）
      audio.currentTime = 0
      audio.play().catch(() => {})
```

**现象** 单曲循环下播完重头开始，进度条在结尾满格停留 ≤250ms 再跳回 0:00（闪一下）。

**触发路径** 切单曲循环 → 拖到接近结尾 → 等自然重播。

**根因** 只改元素时间，未同步 `playerState.currentTime` / `markPosition`（对照 `:490-493` 的「播完停下」分支、`:601-605` 的 seek）；须等下一次 `timeupdate`（节流 250ms，`:445-454`）才纠正。这 250ms 内按 ← 时 `getPosition()`（`usePlayer.ts:130-132`）返回结尾值，会跳到结尾附近。

**修复建议** 该分支 `audio.currentTime = 0` 后补 `playerState.currentTime = 0; markPosition()`。

---

### P3-7（疑似）`a.play()` 结果处理缺 `audio !== a` 守卫

**位置** `src/hooks/player/engine.ts:422-440`；同类在 `play()`：`:511-526`

**原文代码**
```ts
  a.play()
    .then(() => {
      playerState.playing = true
      playerState.error = ''
      clearNoticeLater()
      trackPlay({ key: keyOf(song), name: song.name, artist: song.artists ?? '' })
      markDirty()
    })
    .catch((err) => {
      playerState.playing = false
      markDirty()
    })
```
对照同文件其它处理器均已带守卫：`error`(`:391`)、`timeupdate`(`:447`)、`ended`(`:456`)、`loadedmetadata`(`:497`) 全部为 `if (audio !== a) return`。

**根因/风险** `disposeAudio()` 的注释（`:80-82`）声明「先摘掉引擎引用：后续处理器都会被 `audio !== a` 守卫挡下」，但 `play()` 的 promise 回调**没有**该守卫，与注释所述防线不一致。

**为什么只是 P3（诚实标注）** 专项复核未能构造出有害时序：旧元素 `play()` 的拒绝是**微任务**，而新歌链路要跨 IPC/网络**宏任务**，stale `.catch` 必然先于新歌 `play().then()` 结算并被其覆盖；且 AudioContext 通常首次在用户手势里即为 `running`，`resume()` 挂起分支很难进入。复现思路：在 `analyser.ts:47` 的 `resume()` 前插 `await new Promise(r=>setTimeout(r,3000))`，然后快速切歌。故仅作健壮性缺口报告。

**修复建议** 两处 promise 回调开头补 `if (audio !== a) return`（`play()` 里先取局部引用），并修正 `disposeAudio` 注释使其与实际防线一致。

---

### P3-8（疑似）`attachAnalyser` 建图中途抛错 → 元素永久无声

**位置** `src/hooks/player/analyser.ts:62-88`（对照 `:30-32` 注释）

**原文代码**
```ts
31	 * 要防住的故障。做法：先 await resume 到 running，再一次性完整建图，出错兜底为
32	 * 不接入（元素保持天然播放，声音正常，只是没有频谱）。
```
```ts
62	    const src = audioCtx.createMediaElementSource(a)
63	    const an = audioCtx.createAnalyser()
70	    src.connect(an)
71	    an.connect(audioCtx.destination)
77	  } catch (err) {
80	      audioCtx?.close()
```

**说明** `:62` 一旦成功执行，该 `<audio>` 的输出即被 Web Audio 图接管，规范上没有「撤销路由」的操作；`:63`/`:70`/`:71` 中任一抛错都会落到 `:77` 的 catch，此时 `:80` 的 `close()` 只能关掉上下文，**不能把声音还给元素**。于是 `loadAndPlay` 继续到 `:422 a.play()`：界面显示在播、频谱为 0、**完全没有声音**，直到切下一首才恢复。`:31-32` 承诺的「出错兜底为不接入」只对 `:62` 之前的失败成立（`analysed.has`、`stillCurrent`、`state !== 'running'` 三个早退分支确实安全）。

**诚实标注** `createAnalyser()`/`connect()` 抛错概率很低，故标「疑似」；但注释作为不变量是错的，建议一并修正。

**修复建议** 把 `createMediaElementSource` 挪到 `createAnalyser`/`connect` 之后（节点可先建好再取 source），使失败点全部落在「未接管元素」阶段。

---

### P3-9（疑似）歌词滚动基准取错，高亮行恒定偏离中线

**位置** `src/hooks/useLyricScroll.ts:31-43`

**原文代码**
```ts
    box.scrollTo({
      top: Math.max(0, line.offsetTop - box.clientHeight / 2 + line.clientHeight / 2),
```

**现象（疑似）** 高亮行恒定偏下约 20px（≈ `.np-lyrics` 的 `padding-top`），首末行同样整体下移。

**根因** `offsetTop` 相对 `offsetParent` 而非滚动容器。已核对 CSS：`.lyric-scroll`（`index.css:621-636`）只声明 `width/height/overflow-y`，无 `position`；`.np-lyrics`（`components.css:404-411`）、`.np-panel`（`:397-402`）、`.np`（`:281-287`）均为 static；最近定位祖先是 `components.css:18-19` 的 `.app-main { position: relative; }` → `line.offsetTop` 比「相对滚动内容顶部」多出 `.lyric-scroll` 在 `.app-main` 内的纵向偏移（`.np-lyrics` 的 `padding: 22px 34px`）。

**未实机验证**（只读审查、未启动应用），故标疑似。DevTools 执行 `document.querySelector('.lyric-line').offsetParent` 即可确认。

**修复建议** 给 `.lyric-scroll` 加 `position: relative`，或改用 `line.offsetTop - lines.offsetTop`。

---

## 八、各领域结论（含已检查确认无问题项）

| 领域 | 结论 |
|------|------|
| A 主进程与安全模型 | **发现 3 条**（P0-1、P0-2、P1-1）。`preload.ts` 白名单**未被扩大**，`ipcRenderer` 未整体暴露（逐项核对 `api` 的 14 个方法，全部为具名包装）✓；`localAudioAllowed` 的 `base + sep` 前缀匹配正确，`audio-cache-evil` 类相似目录会被拒 ✓；`readBodyCapped` 逐块累计并即时 cancel，无「读完再判超限」绕过 ✓；`downloadTo` 的 `.part → rename` 原子性、`MAX_AUDIO_BYTES` 上限、超时后 `removeQuietly(part)` 残留清理、`EPERM\|EACCES\|ENOSPC\|EROFS\|EBUSY\|ENOTDIR\|EISDIR\|ENOENT` 磁盘错误分类均**完备** ✓；`enforceCacheLimit` 只处理 `.mp3`（不误删 `.part`），按 mtime 升序先删最旧并跳过 `inUseFile` ✓ |
| B 启动顺序与窗口生命周期 | **无缺陷**。`main.ts:30-31` 的 `setPath` 仍在 `requestSingleInstanceLock()`（:40）与 `whenReady()`（:51）之前 ✓；`appendSwitch`（:25）在 ready 前 ✓；`registerSchemesAsPrivileged` 位于 `mediaProtocol.ts:23` 的**模块顶层**，而 `main.ts:7` 顶层 import 它 → 求值早于 app ready ✓；`getAudioCacheDir()` 与 `resolveLogPaths()` 均为**惰性函数** ✓；`lyricWindow` 每处 `webContents` 访问前都有 `isDestroyed()`（:202、:280、:294、:306）✓；主窗关闭钩子确实阻止了「只剩置顶浮窗导致 `window-all-closed` 不触发」✓；`lyric:resize` 的 `clampInt` 对 NaN/负数/超大值均有夹取 ✓ |
| C 取源链 | **发现 3 条**（P0-3、P0-4、P2-1）——**本领域是本报告初版漏报最严重处**：初版把「`isPreviewSize` 宁漏不误未被破坏」「`br` 传递链逐环为实际码率」判为 ✓，但 P0-4 证明**时长回填恒失败使体检整体失效**，P0-3 证明**酷我把关字段取到了下一条记录**，两条结论因此被推翻。经复核仍成立的部分：`lanes`（基线 :1008）中各 promise 除 kuwo 外均已提前创建（:961、:966、:973、:974），`await` 顺序为 `self → meting → gdstudio → injahow → kuwo` 质量优先 ✓；`previewRejected`（:1046）与 `firstAcceptable` 的 rejected（:246）计数逻辑本身准确 ✓；各平台取源函数及 `lanes` 各 `.then()` 链均有 catch 兜底，**未发现可让 `handleMusicRequest` 整体 reject 的未捕获 rejection** ✓；`cacheKey` 已含 duration（:831）✓；TTL 逐出 + `size>200` 兜底清理（:101-103）✓；`eapiEncrypt`（:710-711）与 `fetchLyricV1`（:778-779）签名算法逐字符一致 ✓；token 校验位于所有分支之前（:819-821），缓存命中路径（:833）与 error 路径均在其后，无绕过 ✓ |
| D 渲染层播放引擎 | **发现 8 条**（P1-2、P1-3、P2-3、P2-4、P2-5、P2-6、P3-5、P3-6）。`loadAndPlay` 的 3 处 seq 校验（:325、:331、:341）均在**写 playerState 之前**且在各 await 之后 ✓（问题在「其它入口不自增 seq」，即 P1-2）；回退命中时身份同步齐全（:336 队列 + :338 currentSong + :340 重取歌词）✓；`triedNoSource` 与队列增删解耦（:354、:647、:672、:689）✓；`scheduleAutoPlay` 的幽灵复活守卫（:108）✓；`pickNext`/`pickUntried`/`ended` 随机分支均从实时队列取值 ✓；`error`/`timeupdate`/`ended`/`loadedmetadata` 四个处理器首行均为 `if (audio !== a) return`，全部状态写入点都在守卫之后 ✓；`revalidatePendingNext`（:30-48）的删除顺延正确 ✓；`shuffleHistory` 改存复合主键后不漂移（:128、:176-184）✓；`shuffleOrder` 越界安全（:191、:572 使用前比对长度）✓；`disposeAudio` 的 `removeAttribute('src')+load()` 避免假 error ✓；`releaseAnalyser` 覆盖所有 dispose 路径（`audio = null` 仅在 `:82`）✓；`analyser` 的 WeakSet 去重 + `stillCurrent` 前置 ✓；`seek`/`loadedmetadata` 对非有限值均有守卫 ✓ |
| E React 渲染层 | **发现 7 条**（P2-2、P2-7、P2-8、P2-9、P2-10、P2-11、P3-9）。`useSyncExternalStore` 引用稳定（`getSnapshot` 返回模块变量，仅 `emit` 整体替换），无「每次新对象→无限 re-render」✓；订阅/退订成对，`onDirty/onPosition` 为刻意单次模块级注册 ✓；`markPosition` 覆盖度：`currentTime` 全部写入点（engine.ts:308/448/490/602/652/678/695）均有 `markPosition` 或经 `emit` 兜底，**唯一例外即 P3-6** ✓；频谱/动画不进 React 状态（Spectrum/SpectrumWave/usePulse 全部 rAF 直写）✓；`duration` 为 Infinity/NaN/0 的派生安全（engine.ts:500、`formatTime`、`total` 的 `\|\|` 链）✓；定时器/监听器/rAF 清理齐全（StatsPage/SearchPage 含 ResizeObserver、useLyricScroll、三个动画 hook、transport/colorEngine 超时、各弹层 window 监听）✓；AudioContext 与频谱节点释放正确 ✓；Scrubber 幽灵拖拽三路复位（pointerup/pointercancel/lostpointercapture）✓；快捷键无过期闭包（`hotRef` + 命令式 `getPosition()`）✓；MediaSession 依赖拆分正确（元数据只依赖 `[currentSong]`）✓；写入侧 try/catch 齐全 ✓（备注：`useLyricPrefs.ts:62` 在渲染期发起一次 IPC，违反「渲染期不做副作用」，但 `syncedToHost` 幂等且该状态本就应推送，未找到可观察后果，不计为缺陷） |
| F 边界值与数据健壮性 | **发现 1 条**（P2-2，白屏）。上游返回非数组时 `searchSongs`/`fetchToplistSongs` 抛错而非静默当空结果 ✓；`id` 为 null/空由 `handleMusicRequest:818` 与 `audioResolve:142` 双向拦截 ✓；`duration` 为 0/负/Infinity 在 `formatTime`、`loadedmetadata`、`seek`、`isPreviewSize` 四处均被挡 ✓；封面 URL 为空/非法由 `coverUrl`/`sizedCoverUrl` 空值分支 + `GuaqBackground` 的 `failedCover` 兜底 ✓；`loadVolume` 正确处理 null/空串回退 0.8 ✓；超长/特殊字符歌名在 `encodeURIComponent`、`kuwoNormTitle` 正则、`audioCachePath` 清洗、`console-message` 500 字符截断处均有防护 ✓；macOS 分支（`app.dock`、`trafficLightPosition`、`titleBarOverlay`、`window-all-closed` 不 quit）齐备 ✓ |
| G 禁区回归 | **9 条中 8 条未被违反**，第 9 条存在相邻风险。①`preload` 暴露面未扩大 ✓ ②token 校验与 `isPreviewSize` 未被削弱、vite 中间件仍 `import { handleMusicRequest }` 复用单一路径（vite.config.ts:7、:23）✓ ③SSRF 防护**未被削弱**（上一次提交反而加固了 IPv4-mapped IPv6），但存在 P0-1/P0-2/P1-1 三个既有绕过 → 按 P0/P1 报出 ④`base:'./'` 未改（vite.config.ts:142），产物仍为 `dist-electron/main.js` 与 `preload.cjs`（build-electron.mjs:40、:46）✓ ⑤两套 tsconfig 的 `strict`/`noUnusedLocals`/`noUnusedParameters` 均仍为 true ✓ ⑥无 CSS→Tailwind、无状态→外部 store、eapi 加密适配未被改动 ✓ ⑦`diagnose-standalone.mjs`/`build-electron.mjs`/`dev-desktop.mjs` 未被整体重写 ✓ ⑧`main.ts` 启动顺序未变 ✓ ⑨`dist/`/`dist-electron/`/`release/`/`node_modules/`/`.electron-data/`/`build/` 未被手改，但 **`release2/` 未被 `.gitignore` 覆盖**（P3-2） |

---

## 九、修复优先级建议

1. **立即**（功能正确性 + 安全）：
   - **P0-3 酷我分段错位** —— 会**播放另一首歌**，是本报告最高危的一条；改一行切段正则即可（已实测修复有效）。
   - **P0-4 时长回填数组解析** —— 使试听体检整体失效并额外拖慢取源最多 15s；改三行。
   - P0-1 末尾点、P0-2 DNS 复检、P1-1 禁跟随重定向 —— 三处改动各 1~3 行。
   - 建议同时补针对 `isAllowedMediaTarget` 与 `kuwoField` 配对、`meting.song` 返回结构的**断言测试**：现有 CI 无任何此类测试，这正是上述缺陷能长期存活的原因。
2. **本版本内**（功能正确性，用户可感知）：P1-2 作废在途取源、P1-3 洗牌 prev 下标、P2-2 存档校验（白屏）、P2-3 无限重试、P2-4 哑键、P2-5 已删曲复活、P2-6 统计灌水、P2-1 酷我匹配门槛。
3. **随后**（体验与性能）：P2-7 拖动全树重渲、P2-8 空格键、P2-9 取源中拖拽、P2-10 歌词偏好校验、P2-11 浮窗播放态、P3-1 空闲收帧、P3-5/6 统计与进度一致性。
4. **按需**：P3-2 至 P3-9（含 3 条疑似，建议先按各自的「一行否证法」确认再改）。

> **补充建议（根因性）**：本项目的安全判定（`isPrivateHost` / `mappedV4` / `isAllowedProxyTarget`）在 `mediaProtocol.ts` 与 `vite.config.ts` 中**手工重复了两份**，且已出现注释与实现漂移（如 `audioCachePath` 注释说「只留字母数字」但白名单含 `%`）。建议抽成单一共享模块并加断言测试 —— 这正是这些 SSRF 缺口能长期存活的原因（CI 无任何此类测试）。同理，`lyricPrefs` 与 `useAppearance` 两套偏好校验标准不一致，也值得统一。
