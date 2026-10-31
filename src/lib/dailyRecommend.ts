// 每日推荐的编排层（唯一做 IO 的地方）。
//
// 一次生成 = 读统计 → 算画像/曲风占比 → 三通道召回 → 重排 → 落当日缓存。
// 之后**当天**再打开只读缓存，零网络请求；跨零点或点「换一批」才重建。
//
// 为什么一定要缓存：召回要打 6 个榜 + 最多 5 次搜索，而日推的语义是
// 「今天的这一批」。若不缓存，每次进页面都重算，用户会看到列表随机跳动，
// 而且上游请求量直接翻几倍。
import { fetchSimilarSongs, searchSongs } from './musicApi'
import type { Song } from '../hooks/player/types'
import { localDayKey, splitArtists, statsWindow } from './playStats'
import type { PlayStatsEntry } from './playStats'
import {
  ARTIST_SEEDS,
  buildExclusion,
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
  SeedSong,
  WeightedArtist,
} from './recommend'
import { fetchExploreLists, fetchGenreLists } from './toplistCache'
import type { CachedList } from './toplistCache'

const LS_DAILY = 'guaq.daily.v2'
const LS_SALT = 'guaq.daily.salt'

/** 画像摘要（随快照一起存，界面直接展示「凭什么推这些」） */
export interface DailyProfileBrief {
  artists: Array<Pick<WeightedArtist, 'name' | 'weight'>>
  genres: Array<Pick<GenreAffinity, 'label' | 'hits' | 'aff'>>
  zhRatio: number
  songCount: number
  favoriteCount: number
  /** 相似召回用到的种子曲名（界面展示「因为你常听《…》」） */
  seeds: string[]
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
  /** 落在探索位上的曲目 key（界面打「探索」标） */
  exploreKeys: string[]
  /** 每个来源实际出了多少首（界面用它说明「这批是怎么来的」） */
  breakdown: Record<CandidateSource, number>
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
      exploreKeys: Array.isArray(p.exploreKeys) ? p.exploreKeys : [],
      profile: p.profile
        ? { ...p.profile, seeds: Array.isArray(p.profile.seeds) ? p.profile.seeds : [] }
        : { artists: [], genres: [], zhRatio: 0, songCount: 0, favoriteCount: 0, seeds: [] },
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
  return list.songs.map((song) => ({ song, from }))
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
  recall: DailySnapshot['recall']
}> {
  // 曲风榜与探索榜并行拉（两者互不依赖，串行会让慢上游的等待叠加）
  const [genreLists, exploreLists] = await Promise.all([fetchGenreLists(), fetchExploreLists()])

  const affinity = computeGenreAffinity(
    history,
    genreLists.map((l) => ({ id: l.id, label: l.label, songs: l.songs })),
    profile.zhRatio,
  )
  const picked = topGenres(affinity)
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
      if (r.status === 'fulfilled') similarSongs.push(...r.value)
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
          for (const song of r.value) {
            if (artistMatches(song.artists, neighbours[i])) extra.push(song)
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
    // 与种子同理：从画像 top 池里按 recallRand 抽样，不同批换不同的熟悉歌手
    const familiarSeeds = pickFamiliarArtists(profile.artists, ARTIST_SEEDS, rand)
    const famSettled = await Promise.allSettled(familiarSeeds.map((a) => searchSongs(a.name)))
    const famSongs: Song[] = []
    famSettled.forEach((r, i) => {
      if (r.status !== 'fulfilled') return
      const name = familiarSeeds[i].name
      for (const song of r.value) {
        // 搜索按相关度混排，可能夹带别人的歌：只收真正属于该歌手的
        if (artistMatches(song.artists, name)) famSongs.push(song)
      }
    })
    pools.familiar = famSongs.map((song) => ({ song, from: 'familiar' as CandidateSource }))
    stat.familiar = pools.familiar.length
  }

  // ── 曲风通道：曲风榜曲目（一份数据两用：既算占比又当候选池）──
  const genreCands: Candidate[] = []
  for (const g of picked) {
    const list = genreLists.find((l) => l.id === g.id)
    genreCands.push(...fromList(list, 'genre'))
  }
  pools.genre = preferUnheard(genreCands, heard)
  stat.genre = pools.genre.length

  // ── 探索通道：榜单曲目，刻意**不按画像过滤** ──
  // 用画像筛探索曲会让「探索」退化成「再听一遍熟悉的歌手」，
  // 榜单的价值正是提供画像之外的外部信号（当下在流行什么）。
  const exploreCands: Candidate[] = []
  for (const l of exploreLists) exploreCands.push(...fromList(l, 'explore'))
  pools.explore = exploreCands
  stat.explore = exploreCands.length

  return { pools, genres: affinity, seeds, recall: stat }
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
      console.debug(`[dbg] 日推命中当日缓存：${cached.songs.length} 首（${cached.origin}）`)
      return cached
    }
  }

  const rand = mulberry32(hashString(`${day}#${salt}#guaq-daily`))
  // 召回抽样用独立种子：与重排互不干扰——调重排逻辑不会改变种子/歌手的选择，
  // 反之亦然。两把钥匙都从 day#salt 派生，同 salt 仍完全可复现。
  const recallRand = mulberry32(hashString(`${day}#${salt}#guaq-recall`))
  const win = statsWindow(7)
  const profile = buildTasteProfile(win, favorites)
  const excluded = buildExclusion(win.recent)
  // 换一批：把上一批出过的歌也排除。只排「紧邻上一批」——缓存会被本批覆盖，
  // 更早的批次已不可查；相邻两批不重复已足以让用户感知「换了」。
  // 若把历史批次全部累计排除，相似通道（每批只有 ~25 首）几个来回就会被排空，
  // 到时候 10 个相似位只能靠曲风/榜单填，「相似曲风」就名存实亡了。
  if (force) {
    const prev = readCache()
    if (prev && prev.day === day) {
      for (const s of prev.songs) {
        excluded.add(`${s.source ?? 'netease'}:${s.id}`)
        excluded.add(titleArtistKey(s.name, s.artists))
      }
    }
  }
  // 入口日志：出问题时能一眼看出「卡在召回」还是「压根没进来」
  console.debug(
    `[dbg] 日推开始生成 ${day}#${salt}：历史 ${win.total.length} 首 / 近 7 天 ${win.recent.length} 首，歌手画像 ${profile.artists.length} 位${profile.coldStart ? '（冷启动）' : ''}`,
  )

  const { pools, genres, seeds, recall: recallStat } = await recall(profile, win.total, recallRand)
  recallStat.excluded = excluded.size

  const ranked = rankCandidates(pools, excluded, {
    rand,
    // 冷启动没有个性化池：把计划整条标成 explore，否则 16 个「相似/熟悉」位实际由榜单曲
    // 填充，界面会显示成「相似 10 首」这种假构成
    plan: profile.coldStart ? new Array<CandidateSource>(DAILY_TOTAL).fill('explore') : undefined,
  })

  if (ranked.length === 0) {
    // 区分「没网」与「有网但确实没得推」：两者该给的提示完全不同。
    // 榜单、相似、熟悉三条都空 = 上游一个都没通，属于网络/接口问题。
    const offline = recallStat.explore === 0 && recallStat.simi === 0 && recallStat.familiar === 0
    throw new Error(offline ? 'daily-network' : 'daily-empty')
  }

  // 各来源实际出曲数：质量排查与界面文案都靠它（配比失真时能一眼看出）
  const breakdown: Record<CandidateSource, number> = {
    familiar: 0,
    similar: 0,
    genre: 0,
    explore: 0,
  }
  for (const r of ranked) breakdown[r.from]++

  const snap: DailySnapshot = {
    day,
    salt,
    builtAt: Date.now(),
    origin: profile.coldStart ? 'cold' : 'personalized',
    songs: ranked.map((r) => r.song),
    // 冷启动时整批都来自榜单，「探索」标会被贴满 20 行 → 标签失去区分意义，直接不打。
    exploreKeys: profile.coldStart
      ? []
      : ranked
          .filter((r) => r.from === 'explore')
          .map((r) => `${r.song.source ?? 'netease'}:${r.song.id}`),
    breakdown,
    profile: {
      artists: profile.artists.slice(0, 6).map((a) => ({ name: a.name, weight: a.weight })),
      genres: genres
        .filter((g) => g.hits > 0)
        .sort((a, b) => b.aff - a.aff)
        .slice(0, 4)
        .map((g) => ({ label: g.label, hits: g.hits, aff: g.aff })),
      zhRatio: profile.zhRatio,
      songCount: profile.songCount,
      favoriteCount: profile.favoriteCount,
      seeds: seeds.map((sd) => sd.name).slice(0, 4),
    },
    recall: recallStat,
  }

  writeCache(snap)
  console.debug(
    `[dbg] 日推已生成 ${snap.day}#${salt}：候选 相似${recallStat.similar}(原始${recallStat.simi})/曲风${recallStat.genre}/熟悉${recallStat.familiar}/探索${recallStat.explore}，排除 ${recallStat.excluded}；出 ${snap.songs.length} 首 → 相似${breakdown.similar}/曲风${breakdown.genre}/熟悉${breakdown.familiar}/探索${breakdown.explore}`,
  )
  return snap
}

/** 判断某首歌是否落在探索位（界面打标用） */
export function isExploreSong(snap: DailySnapshot, song: Song): boolean {
  return snap.exploreKeys.includes(`${song.source ?? 'netease'}:${song.id}`)
}
