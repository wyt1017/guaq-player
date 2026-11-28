// 每日推荐的编排层（唯一做 IO 的地方）。
//
// 一次生成 = 读统计 → 算画像/曲风占比 → 三通道召回 → 重排 → 落当日缓存。
// 之后**当天**再打开只读缓存，零网络请求；跨零点或点「换一批」才重建。
//
// 为什么一定要缓存：召回要打 6 个榜 + 最多 5 次搜索，而日推的语义是
// 「今天的这一批」。若不缓存，每次进页面都重算，用户会看到列表随机跳动，
// 而且上游请求量直接翻几倍。
import { fetchKugouStyleSongs, fetchSimilarSongs, fetchToplists, searchSongs } from './musicApi'
import { MUSIC_TOKEN, musicJson } from '../hooks/player/transport'
import { isNonVocalTitle } from '../hooks/player/types'
import type { Song } from '../hooks/player/types'
import { localDayKey, splitArtists, statsWindow } from './playStats'
import type { PlayStatsEntry } from './playStats'
import {
  ARTIST_SEEDS,
  buildExclusion,
  buildSlotPlan,
  buildTasteProfile,
  computeGenreAffinity,
  DAILY_QUOTA,
  DAILY_TOTAL,
  hashString,
  heardArtists,
  mulberry32,
  pickFamiliarArtists,
  pickSeeds,
  preferUnheard,
  titleArtistKey,
  topNeighbourArtists,
  rankCandidates,
  SEED_SONGS,
  topGenres,
} from './recommend'
import type {
  Candidate,
  CandidatePools,
  CandidateSource,
  GenreAffinity,
  RankedSong,
  SeedSong,
  WeightedArtist,
} from './recommend'
import { fetchExploreLists, fetchExtraGenreLists, fetchGenreLists } from './toplistCache'
import type { CachedList } from './toplistCache'
import { getDislikedKeys } from './dailyDislikes'
import { isUsableKugouSong, kugouTagLabel, pickKugouTags } from './kugouTags'
import { isKnownBad, isKnownPartial, knownBadKeys, markPlayability } from './daily/playability'
import { planSwap } from './daily/swap'

const LS_DAILY = 'guaq.daily.v2'
const LS_SALT = 'guaq.daily.salt'
/**
 * 最近几批出过的歌（排除集用）。
 *
 * 为什么需要它：`guaq.daily.v2` 只存「当前这一批」，换一批即被覆盖，于是
 * 只能排除紧邻的上一批 —— 结果是「第 N+2 批必然回到第 N 批」。
 * 实测连点 5 次「换一批」，第 4 批与第 2 批重合约 13 首，用户看到的就是「没换」。
 * 这里记最近 3 批，把回环周期从 2 拉到 4。
 */
const LS_RECENT = 'guaq.daily.recent'
const RECENT_BATCHES = 3

/**
 * 替补队列长度。
 *
 * 作用只有一个：某首歌播放失败时能立刻换上一首，而不是让用户在列表里看着一首
 * 永远播不了的歌。取 20 = 与本批同规模，足够覆盖「一整天里最多几首失效」。
 * 排序时把计划表拼两遍就有：前 20 是本批，后 20 是同配比的备用池。
 */
const RESERVE_SIZE = 20

interface RecentBatch {
  day: string
  salt: number
  /** 同时存 `${source}:${id}` 与 `歌名|歌手` 两种键，与 rankCandidates 的两套判定对齐 */
  keys: string[]
}

function readRecent(): RecentBatch[] {
  try {
    const raw = localStorage.getItem(LS_RECENT)
    if (!raw) return []
    const arr = JSON.parse(raw) as unknown
    if (!Array.isArray(arr)) return []
    return arr.filter(
      (b): b is RecentBatch =>
        !!b && typeof (b as RecentBatch).day === 'string' && Array.isArray((b as RecentBatch).keys),
    )
  } catch {
    return []
  }
}

function rememberBatch(day: string, salt: number, songs: Song[]): void {
  const keys: string[] = []
  for (const s of songs) {
    keys.push(`${s.source ?? 'netease'}:${s.id}`)
    keys.push(titleArtistKey(s.name, s.artists))
  }
  const list = readRecent().filter((b) => !(b.day === day && b.salt === salt))
  list.push({ day, salt, keys })
  try {
    localStorage.setItem(LS_RECENT, JSON.stringify(list.slice(-RECENT_BATCHES)))
  } catch {
    /* 配额/隐私模式：排除退化为「只排上一批」，不影响生成 */
  }
}

/** 画像摘要（随快照一起存，界面直接展示「凭什么推这些」） */
export interface DailyProfileBrief {
  artists: Array<Pick<WeightedArtist, 'name' | 'weight'>>
  genres: Array<Pick<GenreAffinity, 'label' | 'hits' | 'aff'>>
  zhRatio: number
  songCount: number
  favoriteCount: number
  /** 相似召回用到的种子曲名（界面展示「因为你常听《…》」） */
  seeds: string[]
  /**
   * 本批实际用的酷狗风格标签（展示名）。
   *
   * 单独存一份而不是复用 `genres`：`genres` 是「历史 ∩ 网易官方榜」的亲和度，
   * 只有说唱/欧美/电音/古典四个维度；`kgTags` 才是这批曲风的真实来源，
   * 两者混在一起会让界面上的「曲风占比」变成一个说不清来源的数字。
   */
  kgTags: string[]
}

export interface DailySnapshot {
  /** 生成本批次的日期（本地时区 YYYY-MM-DD） */
  day: string
  /** 「换一批」计数，同一天内递增；参与随机种子 */
  salt: number
  builtAt: number
  /** personalized = 有历史/收藏；cold = 完全冷启动（纯榜单） */
  origin: 'personalized' | 'cold'
  songs: Song[]
  /**
   * 替补队列（同批多排出来的候选）。
   *
   * 用途：某首播放失败时原地换掉它（见 `swapFailedSong`）。老快照没有这个字段，
   * 读取时补空数组——空的时候换歌会失败并保留原曲，不会报错。
   */
  reserve: Song[]
  /** 落在探索位上的曲目 key（界面打「探索」标） */
  exploreKeys: string[]
  /** 每个来源实际出了多少首（界面用它说明「这批是怎么来的」） */
  breakdown: Record<CandidateSource, number>
  /**
   * 本批实际入选的酷狗曲目数。
   *
   * 界面用它决定要不要展示「酷狗风格标签」——标签是从酷狗挑的，但那一批可能全是会员曲
   * 而被过滤光了（实测常见），这时把标签挂出来就是假的「因为你在听华语流行」。
   */
  kgUsed?: number
  profile: DailyProfileBrief
  /** 各通道实际召回到的候选数，排查「为什么今天难听」用 */
  recall: {
    similar: number
    genre: number
    familiar: number
    explore: number
    /** 相似接口原始返回条数（去重/排除前） */
    simi: number
    excluded: number
  }
}

interface SaltStore {
  day: string
  n: number
}

function readSalt(day: string): number {
  try {
    const raw = localStorage.getItem(LS_SALT)
    if (!raw) return 0
    const p = JSON.parse(raw) as Partial<SaltStore>
    // 跨天自动归零：新的一天应该从「第一批」开始，而不是接着昨天的计数递增
    return p && p.day === day && typeof p.n === 'number' && p.n >= 0 ? p.n : 0
  } catch {
    return 0
  }
}

function writeSalt(day: string, n: number): void {
  try {
    localStorage.setItem(LS_SALT, JSON.stringify({ day, n } satisfies SaltStore))
  } catch {
    /* ignore */
  }
}

function readCache(): DailySnapshot | null {
  try {
    const raw = localStorage.getItem(LS_DAILY)
    if (!raw) return null
    const p = JSON.parse(raw) as Partial<DailySnapshot>
    if (!p || typeof p.day !== 'string' || !Array.isArray(p.songs)) return null
    if (p.songs.length === 0) return null
    return {
      day: p.day,
      salt: typeof p.salt === 'number' ? p.salt : 0,
      builtAt: typeof p.builtAt === 'number' ? p.builtAt : 0,
      origin: p.origin === 'cold' ? 'cold' : 'personalized',
      songs: p.songs,
      reserve: Array.isArray(p.reserve) ? p.reserve : [],
      exploreKeys: Array.isArray(p.exploreKeys) ? p.exploreKeys : [],
      kgUsed: typeof p.kgUsed === 'number' ? p.kgUsed : 0,
      profile: p.profile
        ? {
            ...p.profile,
            seeds: Array.isArray(p.profile.seeds) ? p.profile.seeds : [],
            kgTags: Array.isArray(p.profile.kgTags) ? p.profile.kgTags : [],
          }
        : {
            artists: [],
            genres: [],
            zhRatio: 0,
            songCount: 0,
            favoriteCount: 0,
            seeds: [],
            kgTags: [],
          },
      breakdown: p.breakdown ?? { familiar: 0, similar: 0, genre: 0, explore: 0 },
      recall: p.recall ?? {
        similar: 0,
        genre: 0,
        familiar: 0,
        explore: 0,
        simi: 0,
        excluded: 0,
      },
    }
  } catch {
    return null
  }
}

function writeCache(snap: DailySnapshot): void {
  try {
    localStorage.setItem(LS_DAILY, JSON.stringify(snap))
  } catch {
    // 配额问题：日推缓存可重建，丢掉不影响功能，下次进页面重算即可
    try {
      localStorage.removeItem(LS_DAILY)
    } catch {
      /* ignore */
    }
  }
}

/** 歌手名是否匹配（容忍「G.E.M.邓紫棋」与「邓紫棋」这类长短写法差异） */
function artistMatches(songArtists: string, seed: string): boolean {
  const names = splitArtists(songArtists || '')
  const s = seed.replace(/\s+/g, '')
  return names.some((n) => {
    const m = n.replace(/\s+/g, '')
    return m === s || m.includes(s) || s.includes(m)
  })
}

/** 榜单曲目 → 候选（带上来源标记，供重排区分探索位） */
function fromList(list: CachedList | undefined, from: Candidate['from']): Candidate[] {
  if (!list) return []
  return list.songs.filter((s) => !isNonVocalTitle(s.name)).map((song) => ({ song, from }))
}

/**
 * 去掉伴奏/纯音乐/翻唱。
 *
 * 判定复用 `types.isNonVocalTitle`（与搜索去重、服务端取源甄别同一套词表）——
 * 日推原先完全没做这层过滤，而候选主要来自「熟悉歌手的搜索结果」，
 * 搜索结果里混着大量 XX (伴奏)、XX (钢琴版)、[原唱: XX] 的上传版，
 * 用户看到的就是「这批全是翻唱」。
 */
function vocalOnly(songs: Song[]): Song[] {
  return songs.filter((s) => !isNonVocalTitle(s.name))
}

/**
 * 取源探测：只问「有没有可播 url」，**不下载**音频。
 *
 * 为什么必须有这一关：酷狗风格日推的曲目绝大多数是 VIP——实测 S14（华语流行）30 首里
 * 28 首 `pay_type=3`、2 首 `pay_type=1`，免费曲目 0 首。这些歌能列出名字、有封面、
 * 有 hash，但取源时酷狗只回「无权限」，最终落到网易同名重搜（常常是翻唱）或直接失败。
 * 不验证就上桌，用户看到的就是「推荐了一堆点了播不了的歌」——比推得不准更伤。
 *
 * 成本控制：只探测最终入选的酷狗曲目（≤6 首），并行、单条 6s 上限；
 * 探测结果会被服务端 30s 取源缓存复用一次，正式播放时不必再打一遍上游。
 */
const PROBE_TIMEOUT_MS = 3000

type ProbeState = 'ok' | 'partial' | 'dead'

/**
 * 探测一首歌能否取到源，返回三态。
 *
 * `partial` 必须与 `dead` 分开：上游只给 30 秒试听时，服务端回的是
 * `{url:'', reason:'preview-only'}`（403），而彻底没源时 reason 是 `missing`/`upstream`。
 * 两者对推荐的含义不同——试听是「能出声但不完整」，属于**降权**，不该被当成坏歌排除；
 * 混成一档会让「所有源都只给试听」的那批歌被整批换掉，最后日推变短。
 */
async function probePlayable(song: Song): Promise<ProbeState> {
  const src = song.source ?? 'netease'
  try {
    const timeout = new Promise<null>((resolve) =>
      setTimeout(() => resolve(null), PROBE_TIMEOUT_MS),
    )
    const req = musicJson<{ url?: string; reason?: string }>({
      server: src,
      type: 'url',
      id: String(song.id),
      name: song.name,
      artist: song.artists,
      duration: String(song.duration || 0),
      token: MUSIC_TOKEN,
      quality: 'standard',
    })
    const json = await Promise.race([req, timeout])
    if (!json) return 'dead'
    if (json.url) return 'ok'
    return json.reason === 'preview-only' ? 'partial' : 'dead'
  } catch {
    // 探测本身失败一律当作不可播：宁可换一首，也不要把不确定性推给用户
    return 'dead'
  }
}

/**
 * 把入选的酷狗曲目换成「验证过能取到源」的。
 *
 * @param head      已排好序的本批曲目（原地替换，保持位置与配比）
 * @param fallback  备用候选（网易曲风榜等），按顺序补位；不会重复使用已入选的歌
 * @returns 被换掉的曲目数（0 表示全部可用）
 *
 * 替换只发生在**酷狗来源**的条目上：网易条目的可播性由既有五级回退链负责，
 * 在这里再探一遍会把生成耗时翻倍，而它本来就有回退兜底。
 */
async function replaceUnplayableKugou(head: RankedSong[], fallback: Candidate[]): Promise<number> {
  const positions = head.map((r, i) => (r.song.source === 'kugou' ? i : -1)).filter((i) => i >= 0)
  if (positions.length === 0) return 0

  const states = await Promise.all(positions.map((i) => probePlayable(head[i].song)))
  // 结论写回缓存：下次生成直接跳过对「已知能播」的重复探测；
  // 只有试听的记 partial（不排除，只降权），彻底没源的记 bad（排除）。
  positions.forEach((i, k) => {
    const key = `${head[i].song.source ?? 'netease'}:${head[i].song.id}`
    const st = states[k]
    if (st === 'ok') markPlayability(key, true)
    else markPlayability(key, false, undefined, st === 'partial')
  })

  const dead = positions.filter((_, k) => states[k] === 'dead')
  const partial = positions.filter((_, k) => states[k] === 'partial')
  if (dead.length === 0 && partial.length === 0) return 0

  // 替补筛选：dead 必须有替补；partial 只在**有完整版替补**时才换——
  // 没有更好的选择时，留着 30 秒试听也比少一首强（用户至少能按播放听到副歌）。
  const used = new Set(head.map((r) => titleArtistKey(r.song.name, r.song.artists)))
  const pool = fallback.filter((c) => {
    const k = titleArtistKey(c.song.name, c.song.artists)
    if (used.has(k)) return false
    const key = `${c.song.source ?? 'netease'}:${c.song.id}`
    // 替补本身已知只有试听 → 不算「完整版替补」
    return !isKnownBad(key) && !isKnownPartial(key)
  })

  let cursor = 0
  let filledDead = 0
  let filledPartial = 0
  const take = (): Candidate | null => {
    while (cursor < pool.length) {
      const cand = pool[cursor++]
      const k = titleArtistKey(cand.song.name, cand.song.artists)
      if (used.has(k)) continue
      used.add(k)
      return cand
    }
    return null
  }

  for (const pos of dead) {
    const cand = take()
    if (!cand) break
    head[pos] = { song: cand.song, from: cand.from, slot: pos }
    filledDead++
  }
  for (const pos of partial) {
    const cand = take()
    if (!cand) break
    head[pos] = { song: cand.song, from: cand.from, slot: pos }
    filledPartial++
  }

  console.debug(
    `[dbg] 酷狗候选探测：${positions.length} 首 → 无源 ${dead.length}（补位 ${filledDead}）` +
      ` / 仅试听 ${partial.length}（补位 ${filledPartial}，保留 ${partial.length - filledPartial}）` +
      `；替补剩 ${pool.length - cursor}`,
  )
  return filledDead + filledPartial
}

/**
 * 四通道召回：相似（主力）+ 曲风榜 + 熟悉歌手（保底）+ 榜单探索。
 *
 * 配额与理由都在 `recommend.DAILY_QUOTA` 里：**相似通道是主力**，因为它返回的是
 * 「同曲风但别的歌手」——这正是「不要只推听过的歌手」的解法。熟悉歌手只留 2 首，
 * 一方面让用户有落点，一方面不会把整批变回「你听过的那五个人」。
 */
async function recall(
  profile: ReturnType<typeof buildTasteProfile>,
  history: PlayStatsEntry[],
  rand: () => number,
): Promise<{
  pools: CandidatePools
  genres: GenreAffinity[]
  seeds: SeedSong[]
  kgTags: string[]
  /** 酷狗候选取不到源时的补位池（网易曲风榜，已按「新歌手优先」排过） */
  fallback: Candidate[]
  recall: DailySnapshot['recall']
}> {
  // 本批的酷狗风格标签：首位是主语言方向（确定性），其余按 salt 轮换。
  // 标签数 3 = 90 首候选，足够填 4 个曲风位并留出排除余量。
  const kgTagDefs = pickKugouTags(profile.zhRatio, rand, 3)

  // 曲风榜与探索榜、酷狗风格日推三者并行拉：互不依赖，串行会让慢上游的等待叠加。
  // 酷狗**按标签逐个请求**（3 个并行）而不是一次传 3 个标签：上游对多标签是
  // 「并集后再取 30 首」，等于每个风格只分到 10 首，标签失去意义；逐个拉能拿到
  // 3 × 30 首，且某个标签失败只丢它自己那一份。
  // 酷狗失败不能影响整批——它只是曲风位的主要来源，兜底还有网易曲风榜。
  const [genreLists, exploreLists, kgSettled] = await Promise.all([
    fetchGenreLists(),
    fetchExploreLists(),
    Promise.allSettled(kgTagDefs.map((t) => fetchKugouStyleSongs([t.id]))),
  ])
  const kgSongs: Song[] = []
  let kgFailed = 0
  let kgErr = ''
  for (const r of kgSettled) {
    if (r.status === 'fulfilled') kgSongs.push(...r.value)
    else {
      kgFailed++
      kgErr ||= String((r.reason as Error)?.message ?? r.reason).slice(0, 80)
    }
  }
  if (kgFailed > 0) {
    console.debug(`[dbg] 酷狗风格日推 ${kgFailed}/${kgTagDefs.length} 个标签失败：${kgErr}`)
  }
  const kgTags = kgTagDefs.map((t) => kugouTagLabel(t.id))

  const affinity = computeGenreAffinity(
    history,
    genreLists.map((l) => ({ id: l.id, label: l.label, songs: l.songs })),
    profile.zhRatio,
  )
  const picked = topGenres(affinity)
  // ── 曲风通道兜底 ──
  // `GENRE_LISTS` 只有说唱/欧美/电音/古典，**没有华语流行**：听华语的人亲和度恒为 0，
  // 这条通道一首候选都给不出来（实测日志「曲风0」），4 个曲风位全被熟悉通道吃掉。
  // 兜底：从榜单目录里按名字补两个华语向榜（新歌/原创/热歌），走同一套 7 天缓存。
  if (picked.length === 0) {
    try {
      const all = await fetchToplists()
      const known = new Set(genreLists.map((l) => l.id))
      const defs = all
        .filter((t) => !known.has(t.id))
        .filter((t) => ['新歌', '原创', '热歌', '华语'].some((h) => t.name.includes(h)))
        .slice(0, 2)
        .map((t) => ({ id: t.id, label: t.name }))
      if (defs.length > 0) {
        for (const l of await fetchExtraGenreLists(defs)) {
          genreLists.push(l)
          picked.push({ id: l.id, label: l.label, hits: 0, aff: 0, biased: 0 })
        }
        console.debug(
          `[dbg] 曲风通道无命中，兜底补榜 ${defs.map((d) => d.label).join('/')}（${defs.length} 个）`,
        )
      }
    } catch {
      /* 补榜失败不阻塞生成：曲风位会由榜单池借位 */
    }
  }
  const heard = heardArtists(history)

  const pools: CandidatePools = { similar: [], genre: [], familiar: [], explore: [] }
  const stat: DailySnapshot['recall'] = {
    similar: 0,
    genre: 0,
    familiar: 0,
    explore: 0,
    simi: 0,
    excluded: 0,
  }
  let seeds: SeedSong[] = []

  if (!profile.coldStart) {
    // ── 相似通道（主力）──
    // 每个种子固定只回 5 首，所以取 5 个种子；种子按「不同歌手」挑，避免同源重合。
    // 种子用 recallRand 从加权 top 池里**抽样**而不是确定性 top-N：上游对同一首歌
    // 永远返回同样 5 首，种子不变则相似候选池恒定，「换一批」就只是换顺序。
    seeds = pickSeeds(history, SEED_SONGS, rand)
    const settled = await Promise.allSettled(seeds.map((sd) => fetchSimilarSongs(sd.id)))
    const similarSongs: Song[] = []
    for (const r of settled) {
      if (r.status === 'fulfilled') similarSongs.push(...vocalOnly(r.value))
    }
    stat.simi = similarSongs.length
    // 「没听过的歌手」整体前置：相似接口偶尔会回同一歌手的其他歌
    pools.similar = preferUnheard(
      similarSongs.map((song) => ({ song, from: 'similar' as CandidateSource })),
      heard,
    )
    stat.similar = pools.similar.length

    // 相似候选偏少（4 个种子 × 固定 5 首，去重后常常只剩十几首）：
    // 用相似结果里最有代表性的 2 位新歌手再各搜一次，把量补到有余量为止。
    // 只在不足时才发这两个请求——正常情况不额外消耗上游。
    if (pools.similar.length < DAILY_QUOTA.similar + 2) {
      const neighbours = topNeighbourArtists(similarSongs, heard, 2)
      if (neighbours.length > 0) {
        const extraSettled = await Promise.allSettled(neighbours.map((nm) => searchSongs(nm)))
        const extra: Song[] = []
        extraSettled.forEach((r, i) => {
          if (r.status !== 'fulfilled') return
          // 每位补量歌手最多收 6 首：搜索会把这个歌手的整页（50 首）都返回来，
          // 不设上限时一个冷门歌手就能灌满候选池，把真正该推的歌挤掉——
          // 用户视角仍是「怎么整批都是同一个人」。
          let taken = 0
          for (const song of r.value) {
            if (taken >= 6) break
            // 必须再过一次非演唱版判定：这条补量路径原先漏了过滤，
            // 搜索里的「(卡拉OK版）」「(伴奏)」会**绕过** vocalOnly 直接进候选池。
            // 实测症状：日推第 1 首就是「一个诺言 (卡拉OK版）」。
            if (!artistMatches(song.artists, neighbours[i])) continue
            if (isNonVocalTitle(song.name)) continue
            extra.push(song)
            taken++
          }
        })
        if (extra.length > 0) {
          pools.similar = preferUnheard(
            [
              ...pools.similar,
              ...extra.map((song) => ({ song, from: 'similar' as CandidateSource })),
            ],
            heard,
          )
          stat.similar = pools.similar.length
        }
      }
    }

    // ── 熟悉通道（保底 2 首，每人最多 1 首由位置计划天然限制）──
    // 与种子同理：从画像 top 池里按 recallRand 抽样，不同批换不同的熟悉歌手。
    //
    // 为什么不用酷狗搜索（试过，已回退）：酷狗搜索结果里主流歌手几乎全是会员曲
    // （实测「周杰伦」前 10 条 pay_type 全为 3），本项目没有酷狗账号，取源拿不到地址，
    // 最后只能落到网易同名重传——那正是「推了播错版本」的来源。
    // 网易搜索质量一般（合作曲/翻唱偏多），但**它给出的歌能播**，这是保底通道的底线。
    const familiarSeeds = pickFamiliarArtists(profile.artists, ARTIST_SEEDS, rand)
    const famSettled = await Promise.allSettled(familiarSeeds.map((a) => searchSongs(a.name)))
    const famSongs: Song[] = []
    famSettled.forEach((r, i) => {
      if (r.status !== 'fulfilled') return
      const name = familiarSeeds[i].name
      for (const song of r.value) {
        // 搜索按相关度混排，可能夹带别人的歌：只收真正属于该歌手的
        if (artistMatches(song.artists, name) && !isNonVocalTitle(song.name)) famSongs.push(song)
      }
    })
    pools.familiar = famSongs.map((song) => ({ song, from: 'familiar' as CandidateSource }))
    stat.familiar = pools.familiar.length
  }

  // ── 曲风通道：酷狗风格日推为主，网易曲风榜兜底 ──
  // 一份网易曲风榜数据两用（算亲和度 + 当候选池）是旧设计；现在亲和度仍用榜单算，
  // 但**候选池换成酷狗风格日推**——它覆盖 18 个风格（含华语流行），且条目自带
  // 酷狗 hash，播放不必再走「网易 id → 跨源重搜」那条容易落到翻唱的路。
  // 兜底条件：酷狗这一批可用曲目 < 12（不足填 4 席 + 排除余量）时，把网易榜曲补进来。
  const kgCands: Candidate[] = preferUnheard(
    // 两道过滤缺一不可：时长过短（片段/间奏）用 isUsableKugouSong，
    // 伴奏/纯享/翻奏版用 isNonVocalTitle——酷狗条目的曲名同样带「(竹笛纯享版)」这类后缀，
    // 实测漏了这一步会混进第 6 首。
    vocalOnly(kgSongs.filter((s) => isUsableKugouSong(s))).map((song) => ({
      song,
      from: 'genre' as CandidateSource,
    })),
    heard,
  )
  const genreCands: Candidate[] = []
  for (const g of picked) {
    const list = genreLists.find((l) => l.id === g.id)
    genreCands.push(...fromList(list, 'genre'))
  }
  // 网易曲风榜候选：一直是曲风位的主力（酷狗免费曲太少，见 server/kugou.ts 说明），
  // 同时也是「酷狗取不到源时的补位池」（见 replaceUnplayableKugou）。都在内存里，不额外发请求。
  const neteaseGenre = preferUnheard(genreCands, heard)
  pools.genre = preferUnheard([...kgCands, ...neteaseGenre], heard)
  stat.genre = pools.genre.length
  console.debug(
    `[dbg] 曲风通道：酷狗标签 ${kgTags.join('/') || '(无)'} 免费可用 ${kgCands.length} 首` +
      ` + 网易曲风榜 ${neteaseGenre.length} 首 → 池 ${pools.genre.length}`,
  )

  // ── 探索通道：榜单曲目，刻意**不按画像过滤** ──
  // 用画像筛探索曲会让「探索」退化成「再听一遍熟悉的歌手」，
  // 榜单的价值正是提供画像之外的外部信号（当下在流行什么）。
  const exploreCands: Candidate[] = []
  for (const l of exploreLists) exploreCands.push(...fromList(l, 'explore'))
  pools.explore = exploreCands
  stat.explore = exploreCands.length

  return { pools, genres: affinity, seeds, kgTags, fallback: neteaseGenre, recall: stat }
}

/**
 * 取今日推荐。
 *
 * @param favorites 收藏列表（收藏是独立于统计的正向信号，由调用方从 playerState 传入——
 *                  本模块不读 React 状态，保持 lib 层可独立测试）
 * @param force     true = 「换一批」：当天内递增 salt，重新召回
 */
export async function getDailyRecommend(
  favorites: Song[] = [],
  force = false,
): Promise<DailySnapshot> {
  const day = localDayKey()
  let salt = readSalt(day)

  if (force) {
    salt += 1
    writeSalt(day, salt)
  } else {
    const cached = readCache()
    if (cached && cached.day === day && cached.salt === salt) {
      // 负反馈要在这里再过一遍：缓存是「当天 + 当批」**生成时**的结果，而用户
      // 完全可能先生成、再点「不喜欢」、然后重启应用。只在生成路径做排除的话，
      // 命中缓存会把这首歌原样端回来，用户视角就是「点了没用」。
      const disliked = getDislikedKeys()
      const songs = disliked.size
        ? cached.songs.filter((s) => !disliked.has(titleArtistKey(s.name, s.artists)))
        : cached.songs
      const dropped = cached.songs.length - songs.length
      console.debug(
        `[dbg] 日推命中当日缓存：${songs.length} 首（${cached.origin}）` +
          (dropped > 0 ? `，按负反馈滤掉 ${dropped} 首` : ''),
      )
      // 只换 songs，不重算 breakdown：那是召回时的统计口径，本次差异仅来自过滤
      return dropped > 0 ? { ...cached, songs } : cached
    }
  }

  const rand = mulberry32(hashString(`${day}#${salt}#guaq-daily`))
  // 召回抽样用独立种子：与重排互不干扰——调重排逻辑不会改变种子/歌手的选择，
  // 反之亦然。两把钥匙都从 day#salt 派生，同 salt 仍完全可复现。
  const recallRand = mulberry32(hashString(`${day}#${salt}#guaq-recall`))
  const win = statsWindow(7)
  const profile = buildTasteProfile(win, favorites)
  // 基础排除集：近 7 天听过 + 负反馈。两者都是「绝不推荐」，不参与后面的放宽。
  const baseExcluded = buildExclusion(win.recent)
  for (const k of getDislikedKeys()) baseExcluded.add(k)
  // 近 7 天确认取不到源的（播放失败回写 + 生成时探测），直接排除。
  // 注意只排「确认失败」的：能播的也记了缓存，但那只用于跳过重复探测，不参与排除。
  const knownBad = knownBadKeys()
  for (const k of knownBad) baseExcluded.add(k)
  const excluded = new Set(baseExcluded)
  // 换一批：排除**最近 3 批**出过的歌，而不只是上一批。
  // 只排上一批时，第 N+2 批必然回到第 N 批（实测 b4 与 b2 重合约 13 首）——
  // 用户连点两次「换一批」就看见同一批歌，观感是「根本没换」。
  const recentBatches = readRecent()
  const lastBatchKeys = recentBatches.length ? recentBatches[recentBatches.length - 1].keys : []
  if (force) {
    if (recentBatches.length > 0) {
      for (const b of recentBatches) for (const k of b.keys) excluded.add(k)
    } else {
      // 老用户没有 recent 记录：退回「只排上一批」，行为与旧版一致
      const prev = readCache()
      if (prev && prev.day === day) {
        for (const s of prev.songs) {
          excluded.add(`${s.source ?? 'netease'}:${s.id}`)
          excluded.add(titleArtistKey(s.name, s.artists))
        }
      }
    }
  }
  // 入口日志：出问题时能一眼看出「卡在召回」还是「压根没进来」。
  // 同时打出「有效 N 首」——画像只认有效播放，若这个数远小于历史数，
  // 说明这位用户的记录大多是点开就切，推荐偏冷是数据本来如此，不是算法坏了。
  console.debug(
    `[dbg] 日推开始生成 ${day}#${salt}：历史 ${win.total.length} 首（有效 ${profile.validCount} 首）/ 近 7 天 ${win.recent.length} 首，歌手画像 ${profile.artists.length} 位${profile.coldStart ? '（冷启动）' : ''}`,
  )

  const {
    pools,
    genres,
    seeds,
    kgTags,
    fallback: fallbackGenrePool,
    recall: recallStat,
  } = await recall(profile, win.total, recallRand)
  recallStat.excluded = excluded.size

  // 计划表拼两遍：前 20 格是本批，后 20 格是同配比的替补池（RESERVE_SIZE）。
  // 不能只把 total 调大——`buildSlotPlan` 多出来的格子会全塞成 similar，
  // 替补就清一色是「相似」来源，曲风/探索位一旦失败没法同配比补位。
  const basePlan = profile.coldStart
    ? new Array<CandidateSource>(DAILY_TOTAL).fill('explore')
    : buildSlotPlan()
  const rankOpts = { rand, plan: [...basePlan, ...basePlan] }
  let ranked = rankCandidates(pools, excluded, rankOpts)
  let head = ranked.slice(0, DAILY_TOTAL)
  // 排除 3 批之后池子可能被抽干（相似池只有二十几首）。与其给出一个 12 首的残缺批次，
  // 不如退回「只排最近一批」再算一次，取两者里更长的那个。
  if (head.length < DAILY_TOTAL * 0.8 && lastBatchKeys.length > 0) {
    const lite = new Set(baseExcluded)
    for (const k of lastBatchKeys) lite.add(k)
    const again = rankCandidates(pools, lite, rankOpts)
    if (again.length > ranked.length) {
      console.debug(
        `[dbg] 日推排除集过紧（出 ${head.length} 首），退回只排上一批 → ${again.slice(0, DAILY_TOTAL).length} 首`,
      )
      ranked = again
      head = again.slice(0, DAILY_TOTAL)
    }
  }

  if (head.length === 0) {
    // 区分「没网」与「有网但确实没得推」：两者该给的提示完全不同。
    // 榜单、相似、熟悉、曲风四条都空 = 上游一个都没通，属于网络/接口问题。
    // 曲风也要算进来：现在它是酷狗风格日推，是独立于网易的一条链路。
    const offline =
      recallStat.explore === 0 &&
      recallStat.simi === 0 &&
      recallStat.familiar === 0 &&
      recallStat.genre === 0
    throw new Error(offline ? 'daily-network' : 'daily-empty')
  }

  // 酷狗候选上桌前先验证能取到源（VIP 曲目取不到），失败的用网易候选补位。
  // 放在「出错也不影响出批」的位置：探测异常一律降级为「保留原曲」，不要让一次
  // 网络抖动把整批日推弄成失败——失败时 probePlayable 已返回 false，这里只兜住异常。
  let probeFailed = 0
  try {
    // 只探本批：替补不探——它可能永远用不上，为它付取源成本不划算；
    // 真被换上桌后若也失败，播放失败事件会再把它标记掉并继续换下一首。
    probeFailed = await replaceUnplayableKugou(head, fallbackGenrePool)
  } catch (e) {
    console.debug(`[dbg] 酷狗可播性探测异常，保留原批：${String(e).slice(0, 60)}`)
  }
  head = head.filter((r) => !!r.song?.id && !!r.song?.name)

  // 替补队列：与本批去重（探测补位可能从曲风池里拿了同一首），并剔掉已知播不了的
  const headKeys = new Set(head.map((r) => `${r.song.source ?? 'netease'}:${r.song.id}`))
  const reserve: Song[] = []
  const seenReserve = new Set<string>()
  for (const r of ranked.slice(DAILY_TOTAL, DAILY_TOTAL + RESERVE_SIZE)) {
    const s = r.song
    if (!s?.id || !s.name) continue
    const k = `${s.source ?? 'netease'}:${s.id}`
    if (headKeys.has(k) || seenReserve.has(k)) continue
    if (isKnownBad(k)) continue
    seenReserve.add(k)
    reserve.push(s)
  }

  // 各来源实际出曲数：质量排查与界面文案都靠它（配比失真时能一眼看出）
  const breakdown: Record<CandidateSource, number> = {
    familiar: 0,
    similar: 0,
    genre: 0,
    explore: 0,
  }
  for (const r of head) breakdown[r.from]++

  const snap: DailySnapshot = {
    day,
    salt,
    builtAt: Date.now(),
    origin: profile.coldStart ? 'cold' : 'personalized',
    songs: head.map((r) => r.song),
    reserve,
    // 冷启动时整批都来自榜单，「探索」标会被贴满 20 行 → 标签失去区分意义，直接不打。
    exploreKeys: profile.coldStart
      ? []
      : head
          .filter((r) => r.from === 'explore')
          .map((r) => `${r.song.source ?? 'netease'}:${r.song.id}`),
    breakdown,
    kgUsed: head.filter((r) => r.song.source === 'kugou').length,
    profile: {
      artists: profile.artists.slice(0, 6).map((a) => ({ name: a.name, weight: a.weight })),
      genres: genres
        .filter((g) => g.hits > 0)
        .sort((a, b) => b.aff - a.aff)
        .slice(0, 4)
        .map((g) => ({ label: g.label, hits: g.hits, aff: g.aff })),
      zhRatio: profile.zhRatio,
      // 用有效播放曲目数而不是「有记录的曲目数」：后者含点开就切的噪声，
      // 展示成「基于 N 首歌」会让人以为画像比实际更准（这个字段现在界面没读，
      // 但语义必须对，否则将来接上展示就是一处静默的谎）。
      songCount: profile.validCount,
      favoriteCount: profile.favoriteCount,
      seeds: seeds.map((sd) => sd.name).slice(0, 4),
      kgTags,
    },
    recall: recallStat,
  }

  writeCache(snap)
  // 记进「最近几批」：下一批生成时用它做排除，把回环周期从 2 拉到 4
  rememberBatch(day, salt, snap.songs)
  console.debug(
    `[dbg] 日推已生成 ${snap.day}#${salt}：候选 相似${recallStat.similar}(原始${recallStat.simi})/曲风${recallStat.genre}/熟悉${recallStat.familiar}/探索${recallStat.explore}（酷狗风格 ${kgTags.join('/') || '无'}），排除 ${recallStat.excluded}；出 ${snap.songs.length} 首 → 相似${breakdown.similar}/曲风${breakdown.genre}/熟悉${breakdown.familiar}/探索${breakdown.explore}` +
      (probeFailed > 0 ? `；酷狗不可播换掉 ${probeFailed} 首` : ''),
  )
  return snap
}

/** 判断某首歌是否落在探索位（界面打标用） */
export function isExploreSong(snap: DailySnapshot, song: Song): boolean {
  return snap.exploreKeys.includes(`${song.source ?? 'netease'}:${song.id}`)
}

/**
 * 播放失败后把这首从当日批次里换掉（由 `useDailyRecommend` 订阅 `playEvents` 调用）。
 *
 * 为什么放在日推模块而不是播放器：换歌要动的是「当日批次」这份数据，播放器不该知道
 * 日推的存在。事件总线只传「哪个 key 播不了」，换谁由这里决定。
 *
 * 三种情况：
 *   1. 有替补 → 原地替换（位置不变），写回缓存，返回换歌结果；
 *   2. 没替补 → 仍然记下「这首播不了」（明天不再推它），返回 null；
 *   3. 这首歌不在当前批次里（用户在别处点的歌）→ 只记缓存，返回 null。
 *
 * @returns 换成功时给出新快照与被换掉/补上的曲目；否则 null
 */
export function swapFailedSong(
  failKey: string,
  reason?: string,
): {
  snapshot: DailySnapshot
  removed: Song
  added: Song
} | null {
  // 先记结论：即使没有替补，明天也不该再推它。
  // 「只有试听片段」单独记 partial——它不参与排除，只让排序/换歌把它排后。
  markPlayability(failKey, false, undefined, reason === 'preview-only')

  const cached = readCache()
  if (!cached) return null
  const outcome = planSwap(cached.songs, cached.reserve, failKey, isKnownBad, isKnownPartial)
  if (!outcome) {
    // 没有可用替补：至少把这次失败从替补队列里剔掉，避免下次又拿到它
    const cleaned = cached.reserve.filter((s) => !isKnownBad(`${s.source ?? 'netease'}:${s.id}`))
    if (cleaned.length !== cached.reserve.length) {
      writeCache({ ...cached, reserve: cleaned })
    }
    return null
  }

  // 注意：`breakdown` 不重算——它是「生成时的通道构成」，而快照里没有逐曲的通道信息。
  // 换掉一首后界面上的「相似 10/曲风 4」会有 ±1 的误差，这是刻意的取舍：
  // 为了一次换歌去持久化逐曲通道、并让老快照兼容，不值得。
  const next: DailySnapshot = { ...cached, songs: outcome.songs, reserve: outcome.reserve }
  writeCache(next)
  // 今日批次的「出过什么」也要跟着更新：下一批生成时用它做跨批排除
  rememberBatch(next.day, next.salt, next.songs)
  console.debug(
    `[dbg] 日推换歌：《${outcome.removed.name}》取不到源 → 《${outcome.added.name}》（替补剩 ${next.reserve.length}）`,
  )
  return { snapshot: next, removed: outcome.removed, added: outcome.added }
}
