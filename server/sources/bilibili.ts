// Bilibili（B 站）跨源兜底源。
//
// 定位：网易云 / QQ / 酷狗都没有版权（或只给试听片段）时的**第四渠道**。
// B 站音乐区有大量用户投稿的完整音轨（原曲搬运、无损修复、动态歌词版）——
// 实测「晴天 周杰伦」搜索结果前 6 条里有 4 条是完整音频（时长 4:27~4:31，
// 与网易云 269s 基本一致），这正是本项目「版权受限曲只能听到试听」的缺口。
//
// 三条被实测钉住的硬约束（改动前先读）：
//
//  1. **匿名可用，但必须先拿到 buvid3**：不带 cookie 直接打搜索接口会吃 -412 风控。
//     先 GET 一次 https://www.bilibili.com/ 收下 Set-Cookie 里的 buvid3 / b_nut 即可，
//     不需要任何登录态。cookie 在进程内缓存 30 分钟（同一批日推探测只付一次首页开销）。
//
//  2. **搜索走 WBI 签名，老接口只作兜底**：官方 wbi 接口要 `w_rid`（mixinKey 重排 + md5，
//     算法公开，实现在本文件内）；wbi key 从 nav 的 `wbi_img` 取，**未登录也会返回**
//     （实测 nav code=-101 时 data.wbi_img 依然完整）。取不到 key 时退回老接口，
//     老接口更容易被 -412，但带 buvid3 时实测仍可用。
//
//  3. **音频直链必须带 Referer 才能下载**：`dash.audio[].baseUrl` 指向 bilivideo CDN，
//     实测无 Referer 的 HEAD/GET 一律 403，带 `Referer: https://www.bilibili.com/` 才 200。
//     头由下载端补（见 electron/audioCache.ts 的 refererForHost），本源只负责给出 URL，
//     否则就要把「下载要什么头」这种传输层知识泄漏到取源层。
//
// 版本甄别比酷我**更宽**，这是刻意的：
//   B 站标题几乎不可能与网易云标题完全相等（普遍带「【Hi-Res无损】」「【4K修复】」
//   「[动态歌词]」这类前缀/后缀），若照酷我的「归一化标题完全相等」会几乎零命中。
//   所以这里改成三重把关：
//     ① 归一化标题**包含**曲名（曲名长度 ≥2，避免「雨天」这类短词误配）
//     ② 歌手有交集（标题 + UP 主名一起参与，B 站投稿常把歌手写在标题里）
//     ③ 时长接近 ±max(15s, 8%)——这一条负责排除 MV/合集/短片/串烧
//   时长未知（durationSec<=0）时**直接放弃**：B 站候选里同名不同曲的投稿太多，
//   没有时长这一关就只剩「标题包含」，误配概率不可接受。
import { createHash } from 'node:crypto'
import { artistSet, isNonVocalVersion, normTitle, unescText } from '../textMatch'
import type { MetaHit, MetaQuery, MetaSource, SourceDeps } from './types'

const BILI_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const BILI_TIMEOUT_MS = 6000
/** 搜索返回条数：要给三重把关留够候选（B 站同名投稿极多，20 条是实测的性价比拐点） */
const BILI_ROWS = 20
/** 匹配通过后最多实际取几个视频流（每条 = view + playurl + HEAD 三次往返） */
const BILI_MAX_TRIES = 3
/** 首页 cookie / wbi key 的缓存时长：B 站这两样都以小时级轮换，30 分钟足够保守 */
const SESSION_TTL_MS = 30 * 60_000

/**
 * B 站标题里额外的「非演唱版」标记。
 * `isNonVocalVersion` 覆盖了伴奏/纯音乐/remix/串烧等通用标记，但 B 站特有的
 * 「翻唱」「cover」「跟唱」「解说」「reaction」不在其列——这些投稿时长与原曲接近、
 * 歌手信息也能对上（标题常写「周杰伦《晴天》翻唱」），是静默播错人的主要来源。
 */
const BILI_BAD_MARKERS = /翻唱|翻制|cover|跟唱|合唱版|对唱|reaction|解说|re-?upload|搬运版/i

/** WBI 签名用的混淆表（官方前端同一份，顺序敏感，别改） */
const MIXIN_KEY_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28,
  14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54,
  21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
]

interface BiliSession {
  cookie: string
  imgKey: string
  subKey: string
  at: number
}

let session: BiliSession | null = null
let sessionTask: Promise<BiliSession> | null = null

interface BiliSearchItem {
  bvid?: string
  title?: string
  author?: string
  duration?: string
  play?: number
}
interface BiliSearchResp {
  code?: number
  data?: { result?: BiliSearchItem[] }
}
interface BiliViewResp {
  code?: number
  data?: { pages?: Array<{ cid?: number }>; cid?: number; duration?: number; title?: string }
}
interface BiliPlayResp {
  code?: number
  data?: {
    dash?: {
      audio?: Array<{ id?: number; bandwidth?: number; baseUrl?: string; base_url?: string }>
    }
  }
}

function md5Hex(s: string): string {
  return createHash('md5').update(s).digest('hex')
}

function mixinKey(orig: string): string {
  let out = ''
  for (const i of MIXIN_KEY_TAB) out += orig[i] || ''
  return out.slice(0, 32)
}

/** 参数按 key 排序 → 过滤 !'()* → urlencode → 拼 wts → w_rid = md5(query + mixinKey) */
function encWbi(params: Record<string, string>, imgKey: string, subKey: string): string {
  const mixin = mixinKey(imgKey + subKey)
  const all: Record<string, string> = { ...params, wts: String(Math.round(Date.now() / 1000)) }
  const query = Object.keys(all)
    .sort()
    .map(
      (k) =>
        `${encodeURIComponent(k)}=${encodeURIComponent(String(all[k]).replace(/[!'()*]/g, ''))}`,
    )
    .join('&')
  return `${query}&w_rid=${md5Hex(query + mixin)}`
}

/** 收 Set-Cookie 拼成请求头。getSetCookie 在 Node 20+ 才有，缺失时退回合并串解析 */
function cookieFromHeaders(headers: Headers): string {
  const withApi = headers as unknown as { getSetCookie?: () => string[] }
  const raw =
    withApi.getSetCookie?.() ?? (headers.get('set-cookie') ? [headers.get('set-cookie')!] : [])
  const jar: Record<string, string> = {}
  for (const c of raw) {
    // 多个 cookie 可能被合并成「a=1; Expires=…, b=2; …」，先按「, 名字=」切
    for (const piece of c.split(/,(?=\s*[A-Za-z0-9_-]+=)/)) {
      const kv = piece.split(';')[0]
      const i = kv.indexOf('=')
      if (i > 0) jar[kv.slice(0, i).trim()] = kv.slice(i + 1).trim()
    }
  }
  return Object.entries(jar)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ')
}

/** 取（并缓存）匿名会话：buvid3 cookie + WBI 的 imgKey/subKey */
async function getSession(signal: AbortSignal): Promise<BiliSession> {
  if (session && Date.now() - session.at < SESSION_TTL_MS) return session
  if (sessionTask) return sessionTask

  const task = (async (): Promise<BiliSession> => {
    const home = await fetch('https://www.bilibili.com/', {
      headers: { 'User-Agent': BILI_UA },
      signal,
    })
    const cookie = cookieFromHeaders(home.headers)

    // wbi key 从 nav 取。未登录时 code=-101，但 data.wbi_img 仍在（实测）；
    // 取不到就留空，搜索会退回老接口。
    let imgKey = ''
    let subKey = ''
    try {
      const nav = (await (
        await fetch('https://api.bilibili.com/x/web-interface/nav', {
          headers: { 'User-Agent': BILI_UA, Referer: 'https://www.bilibili.com/', Cookie: cookie },
          signal,
        })
      ).json()) as { data?: { wbi_img?: { img_url?: string; sub_url?: string } } }
      const imgUrl = nav?.data?.wbi_img?.img_url || ''
      const subUrl = nav?.data?.wbi_img?.sub_url || ''
      imgKey = imgUrl.slice(imgUrl.lastIndexOf('/') + 1).split('.')[0]
      subKey = subUrl.slice(subUrl.lastIndexOf('/') + 1).split('.')[0]
    } catch {
      /* nav 失败不阻塞：退回老接口 */
    }

    const s: BiliSession = { cookie, imgKey, subKey, at: Date.now() }
    // cookie 为空说明首页也被风控了，别把它缓存成 30 分钟的坏状态
    if (cookie) session = s
    return s
  })()

  sessionTask = task
  try {
    return await task
  } finally {
    sessionTask = null
  }
}

async function biliJson<T>(url: string, sess: BiliSession, signal: AbortSignal): Promise<T | null> {
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': BILI_UA,
        Referer: 'https://www.bilibili.com/',
        Cookie: sess.cookie,
      },
      signal,
    })
    if (!res.ok) return null
    return (await res.json()) as T
  } catch {
    return null
  }
}

/** 去掉搜索结果标题里的 `<em class="keyword">` 高亮标签并解 HTML 实体 */
function cleanTitle(raw: string): string {
  return unescText(
    raw
      .replace(/<[^>]+>/g, '')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;|&apos;/gi, "'")
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>'),
  ).trim()
}

/** B 站时长是 "4:30" / "1:02:03" 这样的串，解析成秒；解析不了返回 0 */
function parseDuration(raw: string | undefined): number {
  if (!raw) return 0
  const s = String(raw).trim()
  if (/^\d+$/.test(s)) return Number(s)
  const parts = s.split(':').map((x) => Number(x))
  if (parts.some((x) => !Number.isFinite(x))) return 0
  if (parts.length === 2) return parts[0] * 60 + parts[1]
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2]
  return 0
}

async function searchBili(
  keyword: string,
  sess: BiliSession,
  signal: AbortSignal,
): Promise<BiliSearchItem[]> {
  const params: Record<string, string> = {
    search_type: 'video',
    keyword,
    page: '1',
    page_size: String(BILI_ROWS),
    order: '',
    platform: 'pc',
    highlight: '1',
  }

  if (sess.imgKey && sess.subKey) {
    const qs = encWbi(params, sess.imgKey, sess.subKey)
    const j = await biliJson<BiliSearchResp>(
      `https://api.bilibili.com/x/web-interface/wbi/search/type?${qs}`,
      sess,
      signal,
    )
    if (j?.code === 0) return j.data?.result || []
  }

  // 老接口兜底：同样要带 buvid3，否则大概率 -412
  const j2 = await biliJson<BiliSearchResp>(
    `https://api.bilibili.com/x/web-interface/search/type?${new URLSearchParams(params)}`,
    sess,
    signal,
  )
  return j2?.code === 0 ? j2.data?.result || [] : []
}

interface BiliCandidate {
  bvid: string
  title: string
  dur: number
  play: number
}

/** 三重把关：标题包含曲名 / 歌手有交集 / 时长接近 */
function pickCandidates(
  items: BiliSearchItem[],
  q: MetaQuery,
  wantTitle: string,
  wantArtists: Set<string>,
  tol: number,
): BiliCandidate[] {
  const out: BiliCandidate[] = []
  for (const it of items) {
    const bvid = it.bvid || ''
    if (!bvid) continue
    const title = cleanTitle(it.title || '')
    if (!title) continue
    const dur = parseDuration(it.duration)
    if (!dur) continue
    // ① 非演唱版：伴奏 / 纯器乐 / remix / 串烧（textMatch 通用口径） + B 站特有的翻唱类
    if (isNonVocalVersion(title)) continue
    if (BILI_BAD_MARKERS.test(title)) continue
    // ② 标题必须包含曲名（归一化后）。这是 B 站相对酷我唯一放宽的地方——
    //    B 站标题普遍带「【Hi-Res无损】」这类前后缀，要求完全相等等于自断命中。
    if (!normTitle(title).includes(wantTitle)) continue
    // ③ 歌手：标题 + UP 主名一起看（投稿常把歌手写标题、UP 主是搬运号）。
    //    这里**必须是归一化后的子串包含**，不能直接用 artistSet 交集：
    //    B 站标题不像网易云用「/」分隔歌手，`artistSet` 会把整条标题（含「无损音质」
    //    「故事的小黄花」等）拼成一个长串，于是「周杰伦」永远不与集合里任何一项相等，
    //    实测这会让「晴天」的 20 条候选全部落选。
    if (wantArtists.size > 0) {
      const hay = normTitle(`${title} ${it.author || ''}`)
      let artistOk = false
      for (const a of wantArtists) {
        // 单字歌手名（极少见）不做包含判定，否则「李」会匹配到一堆无关标题
        if (a.length >= 2 && hay.includes(a)) {
          artistOk = true
          break
        }
      }
      if (!artistOk) continue
    }
    // ④ 时长：排除 MV（长几十秒）、合集（几小时）、片段（几十秒）
    if (Math.abs(dur - q.duration) > tol) continue
    out.push({ bvid, title, dur, play: Number(it.play) || 0 })
  }
  // 播放量高的更可能是稳定可用的完整音轨；同播放量再看时长差
  out.sort((a, b) => b.play - a.play || Math.abs(a.dur - q.duration) - Math.abs(b.dur - q.duration))
  return out
}

/** 取一个视频的最佳音频直链（dash 里码率最高的那条），并做体积体检 */
async function resolveStream(
  c: BiliCandidate,
  q: MetaQuery,
  sess: BiliSession,
  deps: SourceDeps,
  signal: AbortSignal,
): Promise<MetaHit | null> {
  const view = await biliJson<BiliViewResp>(
    `https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(c.bvid)}`,
    sess,
    signal,
  )
  if (view?.code !== 0) return null
  const cid = view.data?.pages?.[0]?.cid || view.data?.cid
  if (!cid) return null

  const play = await biliJson<BiliPlayResp>(
    `https://api.bilibili.com/x/player/playurl?${new URLSearchParams({
      bvid: c.bvid,
      cid: String(cid),
      fnval: '16',
      fnver: '0',
      fourk: '1',
      platform: 'pc',
    })}`,
    sess,
    signal,
  )
  if (play?.code !== 0) return null

  const audios = play.data?.dash?.audio
  if (!Array.isArray(audios) || !audios.length) return null
  // 码率最高的那条：实测匿名单个视频能给 30216(65k)/30232(82k)/30280(184k) 三档
  const best = audios
    .slice()
    .sort((a, b) => (Number(b.bandwidth) || 0) - (Number(a.bandwidth) || 0))[0]
  const url = String(best?.baseUrl || best?.base_url || '')
  if (!/^https?:\/\//i.test(url)) return null

  const br = Math.round((Number(best?.bandwidth) || 0) / 1000)
  // 体积自检：HEAD 必须带 Referer，否则 bilivideo 一律 403（见文件头约束 3）
  let size = 0
  try {
    const head = await fetch(url, {
      method: 'HEAD',
      headers: { 'User-Agent': BILI_UA, Referer: 'https://www.bilibili.com/' },
      signal,
    })
    if (head.ok) size = Number(head.headers.get('content-length') || 0)
  } catch {
    /* HEAD 失败不判死：下载端会再体检一次 */
  }
  if (size > 0 && deps.isPreview(size, q.duration, br)) return null
  if (!(await deps.assertPublic(url))) return null

  console.debug(`[dbg] bilibili 命中 ${c.bvid} ${c.title.slice(0, 40)} br=${br}k size=${size}`)
  return { url, br, size }
}

async function resolveBilibili(q: MetaQuery, deps: SourceDeps): Promise<MetaHit | null> {
  const { name, artist } = q
  const durationSec = q.duration
  if (!name) return null
  // 时长未知直接放弃：B 站同名投稿太多，没有时长这一关只剩「标题包含」，误配不可接受
  if (!durationSec || durationSec <= 0) return null

  const wantTitle = normTitle(name)
  if (wantTitle.length < 2) return null
  const wantArtists = artistSet(artist)
  const tol = Math.max(15, Math.round(durationSec * 0.08))

  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), BILI_TIMEOUT_MS)
  try {
    const sess = await getSession(ctrl.signal)
    if (!sess.cookie) return null

    // 搜索词用「歌名 歌手」：只搜歌名会把一堆同名不同曲的投稿拉进来
    const keyword = `${name} ${artist}`.trim()
    const items = await searchBili(keyword, sess, ctrl.signal)
    if (!items.length) return null

    const cands = pickCandidates(items, q, wantTitle, wantArtists, tol)
    // 「搜到了但一条都没过甄别」与「压根没搜到」是两种完全不同的失败，
    // 日志必须能分开——否则只能靠猜是风控、匹配太严、还是这个词本身没资源。
    console.debug(
      '[dbg] bilibili kw=%s 搜索 %s 条 → 匹配 %s 条',
      keyword,
      items.length,
      cands.length,
    )
    if (!cands.length) {
      if (items.length) {
        console.debug(
          '[dbg] bilibili 候选示例：%s',
          items
            .slice(0, 3)
            .map((i) => `${cleanTitle(i.title || '')} | ${i.duration} | ${i.author || ''}`)
            .join(' ／ '),
        )
      }
      return null
    }

    for (const c of cands.slice(0, BILI_MAX_TRIES)) {
      const hit = await resolveStream(c, q, sess, deps, ctrl.signal)
      if (hit) return hit
    }
    return null
  } catch {
    // 超时/风控/解析异常：静默降级，绝不影响本来能播的歌
    return null
  } finally {
    clearTimeout(timer)
  }
}

export const bilibiliSource: MetaSource = {
  id: 'bilibili',
  // B 站给的是完整音频（dash 音轨），不是试听片段；但直播回放/剪辑可能被剪过，
  // 所以体检照常做（由 resolveStream 的 isPreview 把关）。
  mayPreview: false,
  resolve: resolveBilibili,
}

/** 仅供自检/调试：清空匿名会话缓存 */
export function clearBiliSession(): void {
  session = null
  sessionTask = null
}
