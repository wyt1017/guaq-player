// 酷我（kuwo）兜底源。
//
// 定位：**版权受限曲的垫底渠道**。排在网易云系三条链路（eapi / gdstudio / injahow）之后、
// 同名重搜（netease-alt）之前。中文曲覆盖较好，是当前唯一**不依赖自建服务**的跨平台来源。
//
// 两个公开接口，均无需鉴权：
//   1. search.kuwo.cn/r.s        —— 搜索，返回**单引号伪 JSON**（不是合法 JSON，只能正则取值）
//   2. antiserver.kuwo.cn/anti.s —— 取直链，纯文本返回 url（已是 https，无需升级）
//
// 为什么必须做严格匹配（本源最关键的约束）：
//   实测酷我搜索**极不精确，且永不返回空**——查询不存在的歌名它照样返回一堆无关歌曲
//   （实测搜「zzzqqq不存在的歌名xyzabc」仍返回一个 1.1MB 的真实音频文件）。例如：
//     · 搜「晴天 周杰伦」→ 首条是「晴天 (KTV版伴奏)」/「周杰伦&五月天」/787s（真曲 272s）
//     · 搜「起风了」    → 首条是六首歌的串烧
//     · 搜「稻香 周杰伦」→ 严格同名的全是 10~21s 的片段
//   直接取首条 = **播错歌**，比「取不到源」严重得多。因此这里要求三者同时成立：
//     标题归一化后完全相等 + 歌手有交集 + 时长接近（±max(10s, 5%)）
//   宁可这条 lane 命中率低，也绝不返回一首不相干的歌。
//
// 为什么码率按「未知」处理：实测 anti.s 的 mp3 档返回的是 ~139/161/175/180kbps 不等的真实文件
// （并非固定 128），且 `format=128/320/flac` 一律返回 "res not found" / "refuse request!"，
// 只有 `format=mp3|aac` 有效。故 br 传 0，让 isPreviewSize 走「码率未知」的宽松分支
// （阈值 0.3），避免按错误码率算期望字节数把完整音频误判成片段。
import { artistSet, isNonVocalVersion, normTitle, unescText } from '../textMatch'
import type { MetaHit, MetaQuery, MetaSource, SourceDeps } from './types'

const KUWO_SEARCH = 'http://search.kuwo.cn/r.s'
const KUWO_ANTI = 'http://antiserver.kuwo.cn/anti.s'
const KUWO_TIMEOUT_MS = 8000
const KUWO_RN = 10 // 搜索返回条数：要给「严格匹配」留出足够多的候选去筛
const KUWO_MAX_TRIES = 3 // 匹配后最多实际取几条直链（每条要一次 anti.s + 一次 HEAD）
// 调研记录的固定占位音频字节数（「查无此曲」时返回的同一份文件）。实测本轮未复现，
// 但成本为零，留作保险——它体积正常，骗得过「有 url 就算成功」的粗检。
const KUWO_PLACEHOLDER_SIZE = 181521

/**
 * 搜索文本缓存（5 分钟，最多 200 条）。
 *
 * 为什么值得加：日推生成会对一批候选逐首取源（探测最多 8 首），「换一批」、跨天重算、
 * 以及播放失败后的重试，都会在几分钟内反复问同一批歌。酷我搜索有 8s 超时，
 * 重复请求既拖慢生成，也更容易撞上游限流。缓存的是**原始搜索文本**（与时长无关），
 * 因此同一首歌的不同时长请求可以复用同一次搜索。
 */
const SEARCH_TTL_MS = 5 * 60_000
const SEARCH_CACHE_MAX = 200
const searchCache = new Map<string, { at: number; text: string }>()

/** 同一首歌的并发搜索合并（探测是并发的，两首同源歌曲会同时打过来） */
const inflight = new Map<string, Promise<string>>()

function cacheKey(name: string, artist: string): string {
  return `${normTitle(name)}|${[...artistSet(artist)].sort().join(',')}`
}

function readCache(key: string): string | null {
  const hit = searchCache.get(key)
  if (!hit) return null
  if (Date.now() - hit.at > SEARCH_TTL_MS) {
    searchCache.delete(key)
    return null
  }
  return hit.text
}

function writeCache(key: string, text: string): void {
  searchCache.set(key, { at: Date.now(), text })
  if (searchCache.size <= SEARCH_CACHE_MAX) return
  // 超限：按写入顺序丢最旧的（Map 保持插入顺序，命中不重排——这里够用）
  for (const k of searchCache.keys()) {
    searchCache.delete(k)
    if (searchCache.size <= SEARCH_CACHE_MAX) break
  }
}

/** 从酷我伪 JSON 片段里取单引号字段值（如 'NAME':'起风了'） */
function kuwoField(chunk: string, field: string): string {
  const m = new RegExp(`'${field}':'([^']*)'`).exec(chunk)
  return m ? m[1] : ''
}

/** 取一条直链（anti.s 返回纯文本 url）；失败返回空串 */
async function kuwoDirectUrl(rid: string, signal: AbortSignal): Promise<string> {
  const res = await fetch(
    `${KUWO_ANTI}?type=convert_url&rid=${encodeURIComponent(rid)}&format=mp3&response=url`,
    { headers: { 'User-Agent': NETBASE_UA }, signal },
  )
  if (!res.ok) return ''
  const text = (await res.text()).trim()
  if (!/^https?:\/\//i.test(text)) return ''
  // /nf/ 路径 = 无此资源（占位）；实测的可用直链形如 .../resource/n2/28/88/xxx.mp3
  if (/\/nf\//i.test(text)) return ''
  return text
}

/** 与 server/music.ts 的 eapi 请求同一个 UA：酷我对桌面 UA 更严格 */
const NETBASE_UA =
  'Mozilla/5.0 (Linux; Android 9; MI 8 Build/PKQ1.180729.001; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/74.0.3729.131 Mobile Safari/537.36'

/** 发一次搜索（带缓存与并发合并），返回原始文本 */
async function searchKuwo(name: string, artist: string): Promise<string> {
  const key = cacheKey(name, artist)
  const cached = readCache(key)
  if (cached !== null) return cached
  const running = inflight.get(key)
  if (running) return running

  // 合并中的请求**不能**共用调用方的 AbortSignal：日推探测是并发发起的，
  // 调用方 A 的 8s 超时一触发就会 abort 掉这条共享 fetch，正在等同一 Promise 的
  // 调用方 B 会一起收到 abort 错误 —— 明明 B 的预算还没用完，却被判成「酷我没结果」。
  // 因此共享任务自带计时器与控制器，各调用方只共享结果、不共享取消权。
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), KUWO_TIMEOUT_MS)
  const task = (async () => {
    try {
      const res = await fetch(
        `${KUWO_SEARCH}?all=${encodeURIComponent(`${name} ${artist}`.trim())}` +
          `&ft=music&itemset=web_2013&client=kt&pn=0&rn=${KUWO_RN}&rformat=json&encoding=utf8`,
        { headers: { 'User-Agent': NETBASE_UA }, signal: ctrl.signal },
      )
      if (!res.ok) throw new Error(`kuwo search ${res.status}`)
      const text = await res.text()
      if (text) writeCache(key, text)
      return text
    } finally {
      clearTimeout(timer)
    }
  })()

  inflight.set(key, task)
  try {
    return await task
  } finally {
    inflight.delete(key)
  }
}

/**
 * 酷我兜底取源：按「歌名 + 歌手 + 时长」严格匹配后返回一条通过完整性体检的直链。
 *
 * 自行完成 anti.s 取链 + HEAD 体积自检，返回带 `size` 的候选，使调用方免于二次 HEAD。
 * 任何异常一律吞掉返回 null —— 这条 lane 必须**失败静默**，绝不能让酷我的一次抖动
 * 影响本来能正常播放的歌。
 */
async function resolveKuwo(q: MetaQuery, deps: SourceDeps): Promise<MetaHit | null> {
  const { name, artist } = q
  const durationSec = q.duration
  if (!name) return null
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    const text = await searchKuwo(name, artist)
    // searchKuwo 自带独立的 8s 超时与 AbortController；直链/HEAD 阶段在搜索完成后
    // 重新开始计时。否则搜索耗时接近上限时，后续 anti.s/HEAD 会直接拿到已中止的
    // signal —— 明明搜到了候选，却静默判成「酷我没结果」。
    const ctrl = new AbortController()
    timer = setTimeout(() => ctrl.abort(), KUWO_TIMEOUT_MS)

    // 伪 JSON：切成「每条记录一段」。
    //
    // 为什么锚点是 'AARTIST' 而不是更直观的 'MUSICRID'：酷我字段顺序实测为
    //   NAME …(约 90 个字段)… AARTIST ALBUM ALBUMID ARTIST ARTISTID … DURATION … MUSICRID …
    // 即 MUSICRID 落在记录的**末尾**，而 ARTIST/DURATION 在它之前。按 'MUSICRID' 切时，
    // 每段从「下一条记录的 MUSICRID」开始，段内只含下一条的 MUSICRID 却带着**上一条**的
    // NAME/ARTIST/DURATION —— kuwoField 取首个匹配，于是每条记录的歌手与时长都读成了
    // 上一条的值（整条记录错位一格）。实测「晴天」那条真实 DURATION=269，旧切法读成 787。
    // 后果：③④ 两重把关被污染。实测最危险的一例是「晴天（周杰伦）」（真实歌手=青崖、
    // 时长=329 的翻唱），旧切法偷到上一条的 ARTIST=周杰伦、DURATION=261 → 三重把关全过
    // → 翻唱被当成原曲返回，这正是「播错歌」。
    // 'AARTIST' 在每条记录里都出现、且紧邻 ARTIST 之前，以它为锚点即可让
    // NAME/ARTIST/DURATION/MUSICRID 全部落在**同一条**记录内。
    const chunks = text.split(/(?='AARTIST':)/).slice(1)
    const wantTitle = normTitle(name)
    const wantArtists = artistSet(artist)
    // 时长容差：酷我 DURATION 是整秒，与网易云 dt 相差 1~3s 属正常
    const tol = Math.max(10, Math.round(durationSec * 0.05))

    const matched: Array<{ rid: string; dur: number }> = []
    for (const c of chunks) {
      const rawName = unescText(kuwoField(c, 'NAME'))
      const rid = kuwoField(c, 'MUSICRID').replace(/^MUSIC_/, '')
      const dur = Number(kuwoField(c, 'DURATION')) || 0
      if (!rid || !dur) continue
      // ① 标题：归一化后必须完全相等（排除串烧、同名片段混入）
      if (normTitle(rawName) !== wantTitle) continue
      // ② 非演唱版标记：伴奏 / karaoke / 纯器乐（含括号里的「钢琴版」「弦乐版」）一律弃用
      if (isNonVocalVersion(rawName)) continue
      // ③ 歌手：有交集即可（酷我常带合唱者，如「周杰伦&五月天」）
      if (wantArtists.size > 0) {
        const got = artistSet(kuwoField(c, 'ARTIST'))
        let inter = false
        for (const a of got)
          if (wantArtists.has(a)) {
            inter = true
            break
          }
        if (!inter) continue
      }
      // ④ 时长：必须接近。时长未知时跳过
      if (durationSec > 0 && Math.abs(dur - durationSec) > tol) continue
      // ⑤ 兜底把关：③④ 都是「信息齐备才生效」的条件校验，若上游既没给歌手、
      // 我们也没拿到时长，则只剩 ①② 生效——此时归一化标题相等极易误配（同名不同曲、
      // 翻唱、DJ 版等）。这种「双失守」状态下直接弃用该候选，宁可漏判不可误判。
      if (wantArtists.size === 0 && durationSec <= 0) continue
      matched.push({ rid, dur })
    }
    if (!matched.length) return null

    // 时长最接近的优先
    matched.sort((a, b) => Math.abs(a.dur - durationSec) - Math.abs(b.dur - durationSec))

    for (const m of matched.slice(0, KUWO_MAX_TRIES)) {
      let url = ''
      try {
        url = await kuwoDirectUrl(m.rid, ctrl.signal)
      } catch {
        continue
      }
      if (!url) continue
      // 体积自检：占位文件精确命中，或按「码率未知」比例判为片段 → 换下一条
      // 先做解析后地址复检：酷我直链来自上游，防内网地址被塞进来当 HEAD 目标。
      if (!(await deps.assertPublic(url))) continue
      let size = 0
      try {
        const head = await fetch(url, { method: 'HEAD', signal: ctrl.signal })
        if (head.ok) size = Number(head.headers.get('Content-Length') || 0)
      } catch {
        // HEAD 失败不代表不可用（部分 CDN 不响应 HEAD），交给调用方复检
      }
      if (size === KUWO_PLACEHOLDER_SIZE) continue
      if (size > 0 && deps.isPreview(size, durationSec, 0)) continue
      return { url, br: 0, size }
    }
    return null
  } catch {
    // 超时/网络异常/解析异常：静默降级
    return null
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export const kuwoSource: MetaSource = {
  id: 'kuwo',
  mayPreview: false,
  resolve: resolveKuwo,
}

/** 仅供自检/调试：清空搜索缓存 */
export function clearKuwoSearchCache(): void {
  searchCache.clear()
  inflight.clear()
}
