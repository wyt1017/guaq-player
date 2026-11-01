// 数据同步：今日时长上报 + 收藏/歌单/偏好备份 + 换设备拉取。
//
// 两个设计决定，改之前先看理由：
//
// 1. **上报的是「当日累计」，不是「增量」**。
//    本地 guaq.stats 本来就按天存着当天总数，直接覆盖写上去是幂等的：
//    重复上报、断网补传、一天内多次上报都不会把数字算错。
//    如果改成服务端 inc 累加，任何一次重传都会让时长翻倍 —— 这类 bug 极难发现，
//    因为界面上的数字看起来只是"多了一点"。
//
// 2. **user_id 一律取自会话，绝不接受渲染层传入**。
//    渲染层能拿到 uid，但让它参与写库等于把「写谁的数据」交给前端决定；
//    即使 RLS 会拦，也没有理由留这个口子（RLS 配错一次就是全站可写）。
import type { CloudResult } from './cloudClient'
import { cloudRequest, getSession } from './cloudClient'

/** 一行日聚合，与 Postgres guaq_daily 字段一一对应 */
export interface DailyRow {
  /** YYYY-MM-DD（本地时区，由渲染层算好，主进程不做时区推断） */
  day: string
  seconds: number
  plays: number
  songs: number
  /** 24 个时段桶，与本地 playStats 的 hours 同口径 */
  hours: number[]
  /**
   * 当天播放次数最多的前 N 首（后台「今日最常听」用）。
   * 只传前 10 首、不是全量明细 —— 全量会让免费额度被这张表吃光。
   */
  topSongs?: Array<{ key?: string; name: string; artist?: string; plays: number; seconds?: number }>
}

/** 收藏/歌单/偏好整包 */
export interface UserBlob {
  favorites?: unknown
  playlists?: unknown
  prefs?: unknown
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/

/** PostgREST 的 upsert 需要显式声明冲突列，否则插入重复主键会直接 409 */
const UPSERT_HEADERS = {
  prefer: 'resolution=merge-duplicates,return=minimal',
}

function currentUid(): string | null {
  return getSession()?.uid ?? null
}

/**
 * 清洗一行日数据（pushDaily 与 backfillDaily 共用）。
 * 服务端列是 integer，负数 / NaN / 非 24 长度的时段数组会让整批写入失败。
 */
function cleanRow(row: Partial<DailyRow> | undefined): DailyRow | null {
  if (!row || typeof row.day !== 'string' || !DAY_RE.test(row.day)) return null
  return {
    day: row.day,
    seconds: Math.max(0, Math.round(Number(row.seconds) || 0)),
    plays: Math.max(0, Math.round(Number(row.plays) || 0)),
    songs: Math.max(0, Math.round(Number(row.songs) || 0)),
    hours:
      Array.isArray(row.hours) && row.hours.length === 24
        ? row.hours.map((n) => Math.max(0, Math.round(Number(n) || 0)))
        : [],
  }
}

/** 清洗曲目榜：只保留有名字的条目，最多 10 首（空歌名会让后台榜单出现空行） */
function cleanTopSongs(list: DailyRow['topSongs']): NonNullable<DailyRow['topSongs']> {
  return (Array.isArray(list) ? list : [])
    .filter((s) => s && typeof s.name === 'string' && s.name.trim())
    .slice(0, 10)
    .map((s) => ({
      key: typeof s.key === 'string' ? s.key : '',
      name: s.name.trim(),
      artist: typeof s.artist === 'string' ? s.artist : '',
      plays: Math.max(0, Math.round(Number(s.plays) || 0)),
      seconds: Math.max(0, Math.round(Number(s.seconds) || 0)),
    }))
}

/** 上报某一天的累计值（幂等覆盖） */
export async function pushDaily(row: DailyRow): Promise<CloudResult> {
  const uid = currentUid()
  if (!uid) return { ok: false, status: 401, code: 'NO_SESSION', error: '请先登录' }
  const clean = cleanRow(row)
  if (!clean) return { ok: false, status: 0, code: 'BAD_DAY', error: '日期格式不正确' }

  return cloudRequest('/v1/rdb/rest/guaq_daily?on_conflict=user_id,day', {
    method: 'POST',
    auth: 'user',
    headers: UPSERT_HEADERS,
    // updated_at 必须显式带上：列的 `default now()` 只在 INSERT 时求值，
    // upsert 走 UPDATE 分支时不会自动刷新，后台的「最后上报」会一直停在首次写入的时间。
    body: {
      user_id: uid,
      ...clean,
      top_songs: cleanTopSongs(row.topSongs),
      updated_at: new Date().toISOString(),
    },
  })
}

/** 单批上传的天数：50 行一批，既不会让单次请求过大，也不至于把几十天拆成几十次往返 */
const BACKFILL_CHUNK = 50

/**
 * 历史回填：把本地已有的每一天批量推到云端。
 *
 * 日常 pushDaily 只传「今天」，所以昨天以前的数据永远上不了云 ——
 * 用户用了三个月再登录，后台的「近 30 天」其实只有登录后的那几天。
 *
 * 安全性：走的仍是 (user_id, day) 主键 upsert，重复回填只会覆盖成同样的值，
 * 不会把时长累加。中途某批失败就停在那里并返回错误，已成功的批次保留 ——
 * 再点一次会从头覆盖一遍，结果依然正确。
 */
export async function backfillDaily(rows: DailyRow[]): Promise<CloudResult<{ uploaded: number }>> {
  const uid = currentUid()
  if (!uid) return { ok: false, status: 401, code: 'NO_SESSION', error: '请先登录' }

  // 回填时要额外带上曲目榜，所以这一层比 DailyRow 多一个可选字段
  type CleanRow = DailyRow & { topSongs?: DailyRow['topSongs'] }

  const clean = (Array.isArray(rows) ? rows : [])
    .map((r): CleanRow | null => {
      const c = cleanRow(r)
      if (!c) return null
      // 保留曲目榜原始值：回填若把当天冲成空数组，会清掉当天已经上报的榜单
      return { ...c, topSongs: r?.topSongs }
    })
    .filter((r): r is CleanRow => r !== null)
  if (clean.length === 0) {
    return { ok: true, status: 200, data: { uploaded: 0 } }
  }

  const stamp = new Date().toISOString()
  let uploaded = 0
  for (let i = 0; i < clean.length; i += BACKFILL_CHUNK) {
    // 显式列出列名，不能展开 clean 对象：它里面的字段是 camelCase（topSongs），
    // 而数据库列是 top_songs；多传一个未知列会让整批 400。
    const chunk = clean.slice(i, i + BACKFILL_CHUNK).map((r) => ({
      user_id: uid,
      day: r.day,
      seconds: r.seconds,
      plays: r.plays,
      songs: r.songs,
      hours: r.hours,
      top_songs: cleanTopSongs(r.topSongs),
      updated_at: stamp,
    }))
    const res = await cloudRequest('/v1/rdb/rest/guaq_daily?on_conflict=user_id,day', {
      method: 'POST',
      auth: 'user',
      headers: UPSERT_HEADERS,
      body: chunk,
    })
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        code: res.code,
        error: `回填中断（已上传 ${uploaded} 天）：${res.error ?? '未知错误'}`,
      }
    }
    uploaded += chunk.length
  }
  return { ok: true, status: 200, data: { uploaded } }
}

/** 备份收藏/歌单/偏好（整包覆盖） */
export async function pushBlob(blob: UserBlob): Promise<CloudResult> {
  const uid = currentUid()
  if (!uid) return { ok: false, status: 401, code: 'NO_SESSION', error: '请先登录' }
  return cloudRequest('/v1/rdb/rest/guaq_blobs?on_conflict=user_id', {
    method: 'POST',
    auth: 'user',
    headers: UPSERT_HEADERS,
    body: {
      user_id: uid,
      favorites: blob.favorites ?? [],
      playlists: blob.playlists ?? [],
      prefs: blob.prefs ?? {},
      // 同 pushDaily：upsert 的 UPDATE 分支不会刷新 default now()
      updated_at: new Date().toISOString(),
    },
  })
}

/** 资料行的可变字段。全部可选：只传变化的部分，其余列在 upsert 时保持原值 */
export interface ProfilePatch {
  nickname?: string
  /** 收藏首数（后台统计用） */
  favoritesCount?: number
  /** 歌单个数（后台统计用） */
  playlistsCount?: number
}

/** 更新昵称/收藏数/歌单数并刷新活跃时间（资料行不存在时顺带创建） */
export async function pushProfile(patch: ProfilePatch = {}): Promise<CloudResult> {
  const uid = currentUid()
  if (!uid) return { ok: false, status: 401, code: 'NO_SESSION', error: '请先登录' }
  const body: Record<string, unknown> = { user_id: uid, last_active_at: new Date().toISOString() }
  if (patch.nickname !== undefined) body.nickname = patch.nickname
  // counts 来自渲染层的本地状态，夹一道非负整数，避免脏值把统计污染成 NaN
  if (patch.favoritesCount !== undefined) {
    body.favorites_count = Math.max(0, Math.round(Number(patch.favoritesCount) || 0))
  }
  if (patch.playlistsCount !== undefined) {
    body.playlists_count = Math.max(0, Math.round(Number(patch.playlistsCount) || 0))
  }
  return cloudRequest('/v1/rdb/rest/guaq_profiles?on_conflict=user_id', {
    method: 'POST',
    auth: 'user',
    headers: UPSERT_HEADERS,
    body,
  })
}

export interface CloudPull {
  profile: { nickname?: string; created_at?: string; last_active_at?: string } | null
  daily: Array<DailyRow & { updated_at?: string }>
  blob: { favorites?: unknown; playlists?: unknown; prefs?: unknown; updated_at?: string } | null
}

/**
 * 拉取云端数据（换设备恢复 / 首次登录认领用）。
 * 全部查询不带 user_id 过滤 —— 隔离交给 RLS，客户端拿不到别人的行就说明策略生效了。
 * 如果哪天这里需要手写 user_id=eq.xxx 才能只读到自己的数据，说明 RLS 已经失效。
 */
export async function pullAll(dayLimit = 400): Promise<CloudResult<CloudPull>> {
  const uid = currentUid()
  if (!uid) return { ok: false, status: 401, code: 'NO_SESSION', error: '请先登录' }

  const [profile, daily, blob] = await Promise.all([
    cloudRequest<CloudPull['profile'][]>(
      '/v1/rdb/rest/guaq_profiles?select=nickname,created_at,last_active_at&limit=1',
      {
        auth: 'user',
      },
    ),
    cloudRequest<CloudPull['daily']>(
      `/v1/rdb/rest/guaq_daily?select=day,seconds,plays,songs,hours&order=day.desc&limit=${Math.max(1, Math.min(1000, dayLimit))}`,
      { auth: 'user' },
    ),
    cloudRequest<NonNullable<CloudPull['blob']>[]>(
      '/v1/rdb/rest/guaq_blobs?select=favorites,playlists,prefs,updated_at&limit=1',
      {
        auth: 'user',
      },
    ),
  ])

  // 任意一项失败都要把错误抛回去：静默返回空数据会让客户端误以为
  // "云端没有记录"，进而把本地数据推上去覆盖掉 —— 这是最坏的一种失败模式。
  const failed = [profile, daily, blob].find((r) => !r.ok)
  if (failed) {
    return { ok: false, status: failed.status, code: failed.code, error: failed.error }
  }

  return {
    ok: true,
    status: 200,
    data: {
      profile: Array.isArray(profile.data) && profile.data.length ? profile.data[0] : null,
      daily: Array.isArray(daily.data) ? daily.data : [],
      blob: Array.isArray(blob.data) && blob.data.length ? blob.data![0] : null,
    },
  }
}

/**
 * 注销：删除该用户在云端的三类数据。
 *
 * 为什么需要：用户可以「行使删除权」，而不是只能删本地 —— 否则云端那份
 * 听歌记录他既看不见也删不掉。这是分发前必须有的能力。
 *
 * 范围说明（必须如实告知用户）：
 *  - 删除 guaq_daily / guaq_blobs / guaq_profiles 里属于该 uid 的所有行
 *  - **不删** CloudBase 认证里的账号本身：平台没有开放注销用户的 HTTP 接口，
 *    只能由管理员在控制台删。所以「注销」后同名账号仍可登录，只是数据是空的。
 *
 * 顺序：先删日记录与备份，最后删资料行 —— 反过来的话，中途失败会留下
 * 「资料已没了但听歌记录还在」的状态，后台看着像幽灵用户。
 */
export async function purgeAccountData(): Promise<CloudResult<{ tables: string[] }>> {
  const uid = currentUid()
  if (!uid) return { ok: false, status: 401, code: 'NO_SESSION', error: '请先登录' }

  const done: string[] = []
  for (const table of ['guaq_daily', 'guaq_blobs', 'guaq_profiles']) {
    const res = await cloudRequest(`/v1/rdb/rest/${table}?user_id=eq.${encodeURIComponent(uid)}`, {
      method: 'DELETE',
      auth: 'user',
    })
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        code: res.code,
        error: `删除 ${table} 失败（已清理：${done.join('、') || '无'}）：${res.error ?? ''}`,
      }
    }
    done.push(table)
  }
  return { ok: true, status: 200, data: { tables: done } }
}
