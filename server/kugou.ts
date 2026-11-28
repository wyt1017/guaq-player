// 酷狗网关（gateway.kugou.com）——通用只读能力：风格日推。
//
// 为什么放进 server 而不是渲染层：
//   1. 请求需要 android 签名（salt + 参数排序 + body JSON 的 MD5），签名逻辑只应有一份；
//   2. 浏览器端直连会被 CORS/风控挡住，主进程（或 dev 中间件）发才稳；
//   3. 与 `simi` 同一定位：**只读、不写任何推荐策略**，策略（选哪些 tag、怎么配比）全在
//      `src/lib/kugouTags.ts` 与 `src/lib/dailyRecommend.ts`。
//
// 实测（2026-11-28）：`userid=0` 匿名可拿到 28~30 首/标签，条目自带 hash_320 与 privilege，
// 因此候选可以直接以 `source:'kugou'` 参与播放（取源走既有的酷狗直链/回退链）。
//
// 不做的两件事：
//   - 不做「以歌推歌」：`POST /recommend` 的 `recommend_source` 在匿名态被服务端忽略
//     （5 组不同种子/source_type 返回的首曲完全相同），接进来只会得到「看起来个性化、
//     实际是公共流」的假象。
//   - 不做设备注册（`/risk/v3/r_register_dev` 要 RSA + AES）：`dfid='-'` 已够用。
import { createHash, randomUUID } from 'node:crypto'

/** 酷狗 android 版签名盐值（标准版；概念版 lite 是另一串，本项目不用） */
const KG_SALT = 'OIlwieks28dk2k092lksi2UIkp'
const KG_APPID = '1005'
const KG_CLIENTVER = '20489'
/** 必须是移动客户端 UA：网关按 UA 分流，桌面 UA 会被拒 */
const KG_UA = 'Android15-1070-11083-46-0-DiscoveryDRADProtocol-wifi'
/** 比 meting 的 15s 短：日推生成会并发多条，单条挂住不应拖垮整批 */
const KG_TIMEOUT_MS = 10_000

/** 风格日推返回的原始条目（只声明用到的字段，其余忽略） */
export interface KugouSongItem {
  hash?: string
  songname?: string
  ori_audio_name?: string
  filename?: string
  author_name?: string
  singername?: string
  /** 时长（秒） */
  time_length?: number
  duration?: number
  /** 位标记：实测 0/8/10 都有，8 与 10 均带回 hash_320 */
  privilege?: number
  pay_type?: number
  hash_320?: string
  sizable_cover?: string
  album_audio_id?: number | string
  album_name?: string
  language?: string
}

function md5(s: string): string {
  return createHash('md5').update(s, 'utf8').digest('hex')
}

/**
 * 设备 mid：md5(guid) 的十六进制串按 16 进制大整数转十进制。
 *
 * 必须与官方客户端一致——服务端会校验 mid 与 signature 的配对关系，随便传个数字
 * 会得到 `error_code:200103`（参数错误），而不是明确的鉴权失败。
 */
function calculateMid(guid: string): string {
  const hex = md5(guid)
  let v = 0n
  for (const ch of hex) v = v * 16n + BigInt(parseInt(ch, 16))
  return v.toString()
}

interface KgRequest {
  /** query 参数（会与默认参数合并后一起参与签名） */
  params?: Record<string, string>
  /** 请求体；会 JSON.stringify 后参与签名 */
  body?: unknown
  /**
   * 服务路由（`x-router` 头）。
   *
   * **只在路径本身不含服务名时才传**：`/everyday_song_recommend` 这种裸路径必须靠
   * `x-router` 路由到 `everydayrec.service.kugou.com`；而
   * `/everydayrec.service/everyday_style_recommend` 已经带了服务名，再传同一个
   * `x-router` 会被网关当成「该服务下不存在此路径」直接 404（实测）。
   */
  router?: string
}

/**
 * 发一个已签名的网关请求。
 *
 * 签名覆盖三层，漏一层就是 200101/200103：
 *   ① query 里所有参数（含 dfid/mid/uuid/appid/clientver/clienttime）；
 *   ② **body 的 JSON 字符串**（空 body 时是空串）；
 *   ③ 前后各拼一次盐值，整体取 MD5。
 * 另外 `clienttime` 必须是**秒**——毫秒会直接被判参数错误。
 */
async function kgPost<T>(path: string, req: KgRequest): Promise<T> {
  const mid = calculateMid(randomUUID())
  const clienttime = Math.floor(Date.now() / 1000)
  const params: Record<string, string> = {
    dfid: '-',
    mid,
    uuid: '-',
    appid: KG_APPID,
    clientver: KG_CLIENTVER,
    clienttime: String(clienttime),
    ...(req.params || {}),
  }
  const dataStr = req.body === undefined ? '' : JSON.stringify(req.body)
  const sorted = Object.keys(params)
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join('')
  params.signature = md5(`${KG_SALT}${sorted}${dataStr}${KG_SALT}`)

  const qs = new URLSearchParams(params).toString()
  const headers: Record<string, string> = {
    'User-Agent': KG_UA,
    dfid: '-',
    mid,
    clienttime: String(clienttime),
    'kg-rc': '1',
    'kg-thash': '5d816a0',
    'kg-rec': '1',
    'kg-rf': 'B9EDA08A64250DEFFBCADDEE00F8F25F',
  }
  if (req.router) headers['x-router'] = req.router
  if (dataStr) headers['Content-Type'] = 'application/json'

  /**
   * 网关会**偶发**返回 502（HTML 错误页，无 JSON），实测同一请求换个 mid 就好——
   * 属于边缘节点负载问题，不是参数错。日推一天只生成 1~4 次，重试一次的成本
   * 远低于「今天这批没有曲风补充」。只重试 5xx，4xx/业务错误直接抛。
   */
  const attempt = async (): Promise<T> => {
    const res = await fetch(`https://gateway.kugou.com${path}?${qs}`, {
      method: 'POST',
      headers,
      body: dataStr || undefined,
      signal: AbortSignal.timeout(KG_TIMEOUT_MS),
    })
    if (!res.ok) {
      const err = new Error(`kugou ${res.status}`) as Error & { status?: number }
      err.status = res.status
      throw err
    }
    const json = (await res.json()) as { status?: number; data?: { song_list?: KugouSongItem[] } }
    if (json?.status !== 1) throw new Error('kugou upstream status')
    return json as T
  }

  try {
    return await attempt()
  } catch (e) {
    const status = (e as { status?: number }).status
    if (status && status >= 500) {
      console.debug(`[dbg] 酷狗网关 ${status}，重试一次`)
      return await attempt()
    }
    throw e
  }
}

/**
 * 按风格标签取「今日风格日推」——**只保留免费曲**。
 *
 * @param tagIds 风格/语种/心情/场景 id（见 `src/lib/kugouTags.ts` 的 `KUGOU_TAGS`）。
 *               逗号分隔传多个；上游对多标签是**并集后再取一批**，不会按标签分组，
 *               所以调用方应按标签逐个请求（本项目就是这么做的）。
 *
 * 为什么必须在这里砍掉 `pay_type !== 0`（实测 2026-11-28）：
 *   酷狗日推的曲目绝大多数是 VIP——S14（华语流行）30 首 pay_type 全是 3，
 *   S5（民谣）/S11（摇滚）也各只有 2 首 0。而 `pay_type=0` 的曲目经既有
 *   `kugou-meting` 取源 4/4 成功，`pay_type=1/3` 则 0/2 成功（只回「无权限」）。
 *   把 VIP 曲目放进候选池，最终只会变成「点了播不了」或落到网易同名重传，
 *   所以在数据入口就丢掉：比事后逐首探测省一次上游往返，也不会污染池子。
 *
 * 代价：每个标签通常只剩 0~2 首可用，因此这条通道只能当**曲风位的补充**，
 * 不能当主力（`dailyRecommend` 里与网易曲风榜合并使用）。
 */
export async function fetchKugouStyleSongs(tagIds: string[]): Promise<KugouSongItem[]> {
  const tagids = tagIds
    .map((t) => t.trim())
    .filter(Boolean)
    .join(',')
  if (!tagids) return []
  const json = await kgPost<{ data?: { song_list?: KugouSongItem[] } }>(
    '/everydayrec.service/everyday_style_recommend',
    // 不传 router：路径已带服务名，再传 x-router 会 404（见 KgRequest.router 注释）
    { params: { tagids }, body: {} },
  )
  const list = Array.isArray(json?.data?.song_list) ? json.data.song_list : []
  return list.filter((s) => s.pay_type === 0)
}
