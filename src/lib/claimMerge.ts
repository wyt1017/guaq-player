// 同一账号「再次认领」时的本地桶合并（数据丢失审计 R-02，纯函数：零 IO、零依赖）。
//
// 背景：首次登录时 claimLocalData 会把未登录桶复制到账号桶并记下 CLAIM_FLAG。
// 之后退出登录 / 会话失效 / 离线使用期间写进未登录桶的新数据，在再次登录同一
// 账号时原本永远认领不回来（见下方 accountScope.claimLocalData）。
//
// 这里只负责「合并」这一半：accountScope 判断标记属于同一 uid 后，对已存在的
// 账号桶 key 调用 mergeClaimValue()。约束：
//   1. 只增不减：账号桶里已有的条目一律保留，不覆盖、不删除；
//   2. 幂等：两份数据相同时返回 null（调用方不计入变更、不写盘）；
//   3. 未知/损坏的输入返回 null：宁可不动账号桶，也不把坏数据写进去；
//   4. 队列、播放模式、音量、偏好等不做合并，由调用方按「账号桶缺失才复制」处理。
//
// 统计存档按「按天/按曲目取较大值」合并，而不是相加：未登录桶里仍保留着首次
// 认领时的旧快照，直接相加会把旧历史重复算一遍；取最大值与云端 mergeCloudDaily
// 的口径一致 —— 宁可少算一点（同一天两段互不可见的新增只取较大者），也绝不虚高。

type Plain = Record<string, unknown>

interface DayTotals {
  seconds: number
  plays: number
  songs: number
}

function isPlain(v: unknown): v is Plain {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

/** 非负有限数；脏值按 0 处理（与 playStats 的 nonNegInt 同口径，保留小数秒不四舍五入） */
function num(v: unknown): number {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : 0
}

function parse(raw: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(raw) }
  } catch {
    return { ok: false }
  }
}

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T
}

// ── 歌曲主键（与 hooks/player/types.ts 的 keyOf 同口径）──────────────

function songKeyOf(raw: unknown): string | null {
  if (!isPlain(raw)) return null
  const id = raw.id
  if (typeof id !== 'number' && !(typeof id === 'string' && id !== '')) return null
  const source = typeof raw.source === 'string' && raw.source ? raw.source : 'netease'
  return `${source}:${id}`
}

/** 与 persistence.isSong 相同的宽松校验：只要求能安全算出主键 */
function isSongLike(raw: unknown): raw is Plain {
  if (!isPlain(raw)) return false
  const id = raw.id
  if (typeof id !== 'number' && !(typeof id === 'string' && id !== '')) return false
  return typeof raw.name === 'string' && typeof raw.artists === 'string'
}

// ── 收藏 ──────────────────────────────────────────────────────────────

function mergeFavorites(targetRaw: string, sourceRaw: string): string | null {
  const tp = parse(targetRaw)
  const sp = parse(sourceRaw)
  if (!tp.ok || !sp.ok || !Array.isArray(tp.value) || !Array.isArray(sp.value)) return null
  const target = tp.value
  const source = sp.value
  const have = new Set<string>()
  for (const item of target) {
    const k = songKeyOf(item)
    if (k) have.add(k)
  }
  const out = [...target]
  let changed = false
  for (const item of source) {
    if (!isSongLike(item)) continue
    const k = songKeyOf(item)
    if (!k || have.has(k)) continue
    have.add(k)
    out.push(clone(item))
    changed = true
  }
  return changed ? JSON.stringify(out) : null
}

// ── 歌单：同 id 合入歌曲，账号桶没有的整张补入 ─────────────────────────

function mergePlaylists(targetRaw: string, sourceRaw: string): string | null {
  const tp = parse(targetRaw)
  const sp = parse(sourceRaw)
  if (!tp.ok || !sp.ok || !Array.isArray(tp.value) || !Array.isArray(sp.value)) return null
  const out: unknown[] = [...tp.value]
  const indexById = new Map<string, number>()
  const isPlaylist = (p: unknown): p is Plain =>
    isPlain(p) &&
    typeof p.id === 'string' &&
    p.id !== '' &&
    typeof p.name === 'string' &&
    Array.isArray(p.songs)
  out.forEach((p, i) => {
    if (isPlaylist(p)) indexById.set(p.id as string, i)
  })
  let changed = false
  for (const spItem of sp.value) {
    if (!isPlaylist(spItem)) continue
    const pid = spItem.id as string
    const idx = indexById.get(pid)
    if (idx === undefined) {
      out.push(clone(spItem))
      indexById.set(pid, out.length - 1)
      changed = true
      continue
    }
    const tpItem = out[idx] as Plain
    const targetSongs = tpItem.songs as unknown[]
    const have = new Set<string>()
    for (const s of targetSongs) {
      const k = songKeyOf(s)
      if (k) have.add(k)
    }
    let added = 0
    for (const s of spItem.songs as unknown[]) {
      if (!isSongLike(s)) continue
      const k = songKeyOf(s)
      if (!k || have.has(k)) continue
      have.add(k)
      targetSongs.push(clone(s))
      added++
    }
    if (added > 0) changed = true
  }
  return changed ? JSON.stringify(out) : null
}

// ── 统计存档 ──────────────────────────────────────────────────────────

function sanitizeTotals(raw: unknown): DayTotals {
  if (!isPlain(raw)) return { seconds: 0, plays: 0, songs: 0 }
  return { seconds: num(raw.seconds), plays: num(raw.plays), songs: num(raw.songs) }
}

/** 某天本地逐曲合计（与 playStats.localDayTotals 同口径） */
function localTotals(store: Plain, day: string): DayTotals {
  const days = isPlain(store.days) ? store.days : {}
  const map = isPlain(days[day]) ? (days[day] as Plain) : {}
  let seconds = 0
  let plays = 0
  for (const e of Object.values(map)) {
    if (!isPlain(e)) continue
    seconds += num(e.seconds)
    plays += num(e.plays)
  }
  return { seconds: Math.round(seconds), plays, songs: Object.keys(map).length }
}

/** 某天 24 桶之和（与 playStats.hoursSumOf 同口径：逐桶四舍五入后求和） */
function hoursSumOf(store: Plain, day: string): number {
  if (!isPlain(store.hours)) return 0
  const arr = store.hours[day]
  if (!Array.isArray(arr)) return 0
  let sum = 0
  for (let h = 0; h < 24; h++) {
    const v = num(arr[h])
    if (v > 0) sum += Math.round(v)
  }
  return sum
}

/** 某天合并后的日级汇总（与 playStats.dayTotals 同口径） */
function dayTotalsOf(store: Plain, day: string): DayTotals {
  const local = localTotals(store, day)
  const baseMap = isPlain(store.cloudBase) ? store.cloudBase : {}
  const base = sanitizeTotals(baseMap[day])
  return {
    seconds: Math.max(local.seconds + base.seconds, hoursSumOf(store, day)),
    plays: local.plays + base.plays,
    songs: local.songs + base.songs,
  }
}

/** 合并两条同键记录：数值取较大值、身份字段只补缺失，绝不减小已有值 */
function mergeEntry(a: Plain, b: Plain): { entry: Plain; changed: boolean } {
  const entry: Plain = { ...a }
  let changed = false
  for (const field of ['plays', 'seconds'] as const) {
    const av = num(a[field])
    const bv = num(b[field])
    if (bv > av) {
      entry[field] = bv
      changed = true
    }
  }
  // starts 是后加字段：保留原存档「缺省按 plays 兜底」的读口径，两边都没有时不凭空新增
  if (a.starts !== undefined || b.starts !== undefined) {
    const av = a.starts !== undefined ? num(a.starts) : num(a.plays)
    const bv = b.starts !== undefined ? num(b.starts) : num(b.plays)
    const next = Math.max(av, bv)
    if (a.starts === undefined || next !== num(a.starts)) {
      entry.starts = next
      changed = true
    }
  }
  // 身份字段（含旧存档遗留在天记录里的副本）：只补账号桶缺失的，不覆盖已有值
  for (const field of ['key', 'name', 'artist', 'cover', 'duration'] as const) {
    if (a[field] === undefined && b[field] !== undefined) {
      entry[field] = b[field]
      changed = true
    }
  }
  return { entry, changed }
}

function mergeStats(targetRaw: string, sourceRaw: string): string | null {
  const tp = parse(targetRaw)
  const sp = parse(sourceRaw)
  if (!tp.ok || !sp.ok || !isPlain(tp.value) || !isPlain(sp.value)) return null
  const target = tp.value
  const source = sp.value
  // 账号桶核心字段若存在却不是对象，说明它本身已损坏：不做合并，交给 load() 的 .corrupt 流程
  for (const field of ['days', 'total', 'hours', 'cloudBase', 'cloudDays'] as const) {
    if (target[field] !== undefined && !isPlain(target[field])) return null
  }

  const merged = clone(target) as Plain
  let changed = false

  // ① days：按天并集；同一天同曲目逐字段取最大值
  const srcDays = isPlain(source.days) ? source.days : {}
  const tgtDays = isPlain(merged.days) ? merged.days : {}
  let daysTouched = false
  for (const [day, rawDay] of Object.entries(srcDays)) {
    if (!isPlain(rawDay)) continue
    const existing = tgtDays[day]
    if (existing !== undefined && !isPlain(existing)) continue
    if (existing === undefined) {
      const copied: Plain = {}
      for (const [key, rawEntry] of Object.entries(rawDay)) {
        if (isPlain(rawEntry)) copied[key] = clone(rawEntry)
      }
      if (Object.keys(copied).length === 0) continue
      tgtDays[day] = copied
      daysTouched = true
      changed = true
      continue
    }
    const dayMap = existing as Plain
    for (const [key, rawEntry] of Object.entries(rawDay)) {
      if (!isPlain(rawEntry)) continue
      const cur = dayMap[key]
      if (cur === undefined) {
        dayMap[key] = clone(rawEntry)
        daysTouched = true
        changed = true
      } else if (isPlain(cur)) {
        const mergedEntry = mergeEntry(cur, rawEntry)
        if (mergedEntry.changed) {
          dayMap[key] = mergedEntry.entry
          daysTouched = true
          changed = true
        }
      }
    }
  }
  if (daysTouched && !isPlain(merged.days)) merged.days = tgtDays

  // ② total：按曲目并集；数值取较大值，身份字段只补缺失
  const srcTotal = isPlain(source.total) ? source.total : {}
  const tgtTotal = isPlain(merged.total) ? merged.total : {}
  let totalTouched = false
  for (const [key, rawEntry] of Object.entries(srcTotal)) {
    if (!isPlain(rawEntry)) continue
    const cur = tgtTotal[key]
    if (cur === undefined) {
      tgtTotal[key] = clone(rawEntry)
      totalTouched = true
      changed = true
    } else if (isPlain(cur)) {
      const mergedEntry = mergeEntry(cur, rawEntry)
      if (mergedEntry.changed) {
        tgtTotal[key] = mergedEntry.entry
        totalTouched = true
        changed = true
      }
    }
  }
  if (totalTouched && !isPlain(merged.total)) merged.total = tgtTotal

  // ③ hours：按时段逐桶取最大值
  const srcHours = isPlain(source.hours) ? source.hours : {}
  const tgtHours = isPlain(merged.hours) ? merged.hours : {}
  let hoursTouched = false
  for (const [day, rawArr] of Object.entries(srcHours)) {
    if (!Array.isArray(rawArr)) continue
    const cur = tgtHours[day]
    if (cur !== undefined && !Array.isArray(cur)) continue
    if (cur === undefined) {
      const next = Array.from({ length: 24 }, (_, h) => num(rawArr[h]))
      if (!next.some((v) => v > 0)) continue
      tgtHours[day] = next
      hoursTouched = true
      changed = true
      continue
    }
    const curArr = cur as unknown[]
    const next = Array.from({ length: 24 }, (_, h) => Math.max(num(curArr[h]), num(rawArr[h])))
    if (next.some((v, h) => v !== num(curArr[h]))) {
      tgtHours[day] = next
      hoursTouched = true
      changed = true
    }
  }
  if (hoursTouched && !isPlain(merged.hours)) merged.hours = tgtHours

  // ④ cloudBase：它是「相对本地逐曲合计的差额」，不能直接取 max 后加到合并后的逐曲合计上
  //    （那样会把账号的云基线叠到本地更大的逐曲合计上，重复计数）。改为先算两边合并后的
  //    日级总量目标，再折算回相对合并后本地逐曲合计的差额，与 mergeCloudDaily 同口径。
  if (isPlain(target.cloudBase) || isPlain(source.cloudBase)) {
    const allDays = new Set<string>()
    for (const src of [target, source]) {
      for (const field of ['days', 'hours', 'cloudBase'] as const) {
        const obj = src[field]
        if (isPlain(obj)) for (const day of Object.keys(obj)) allDays.add(day)
      }
    }
    const curBase = isPlain(merged.cloudBase) ? (merged.cloudBase as Plain) : {}
    const nextBase: Plain = { ...curBase }
    let baseChanged = false
    for (const day of allDays) {
      const ta = dayTotalsOf(target, day)
      const sb = dayTotalsOf(source, day)
      const local = localTotals(merged, day)
      const hsum = hoursSumOf(merged, day)
      const seconds = Math.max(0, Math.max(ta.seconds, sb.seconds, hsum) - local.seconds)
      const plays = Math.max(0, Math.max(ta.plays, sb.plays) - local.plays)
      const songs = Math.max(0, Math.max(ta.songs, sb.songs) - local.songs)
      const prev = isPlain(curBase[day]) ? sanitizeTotals(curBase[day]) : null
      if (seconds > 0 || plays > 0 || songs > 0) {
        if (!prev || prev.seconds !== seconds || prev.plays !== plays || prev.songs !== songs) {
          nextBase[day] = { seconds, plays, songs }
          baseChanged = true
        }
      } else if (prev) {
        delete nextBase[day]
        baseChanged = true
      }
    }
    if (baseChanged) {
      if (Object.keys(nextBase).length > 0) merged.cloudBase = nextBase
      else delete merged.cloudBase
      changed = true
    }
  }

  // ⑤ 旧版字段 cloudDays：原样按天逐字段取大；load() 会按合并后的本地记录再迁移为 cloudBase
  if (isPlain(source.cloudDays) && Object.keys(source.cloudDays).length > 0) {
    const srcLegacy = source.cloudDays
    if (!isPlain(merged.cloudDays)) {
      merged.cloudDays = clone(srcLegacy)
      changed = true
    } else {
      const tgtLegacy = merged.cloudDays as Plain
      for (const [day, rawV] of Object.entries(srcLegacy)) {
        if (!isPlain(rawV)) continue
        const sv = sanitizeTotals(rawV)
        const curRaw = tgtLegacy[day]
        const tv = sanitizeTotals(curRaw)
        const next = {
          seconds: Math.max(tv.seconds, sv.seconds),
          plays: Math.max(tv.plays, sv.plays),
          songs: Math.max(tv.songs, sv.songs),
        }
        if (
          isPlain(curRaw) &&
          next.seconds === tv.seconds &&
          next.plays === tv.plays &&
          next.songs === tv.songs
        ) {
          continue
        }
        if (next.seconds === 0 && next.plays === 0 && next.songs === 0) continue
        tgtLegacy[day] = next
        changed = true
      }
    }
  }

  return changed ? JSON.stringify(merged) : null
}

// ── 队列：账号桶为空时才整体复制（队列顺序无法有意义地合并）────────────

function mergeQueue(targetRaw: string, sourceRaw: string): string | null {
  const tp = parse(targetRaw)
  const sp = parse(sourceRaw)
  if (!tp.ok || !sp.ok || !Array.isArray(tp.value) || !Array.isArray(sp.value)) return null
  if (tp.value.length === 0 && sp.value.length > 0) return JSON.stringify(sp.value)
  return null
}

/**
 * 合并一个已存在于账号桶的 key。返回合并后的 JSON 字符串；无变化/不支持/数据损坏时返回 null。
 * 调用方必须保证：返回 null 时不得改写账号桶原值。
 */
export function mergeClaimValue(
  baseKey: string,
  targetRaw: string,
  sourceRaw: string,
): string | null {
  switch (baseKey) {
    case 'guaq.favorites':
      return mergeFavorites(targetRaw, sourceRaw)
    case 'guaq.playlists':
      return mergePlaylists(targetRaw, sourceRaw)
    case 'guaq.stats':
      return mergeStats(targetRaw, sourceRaw)
    case 'guaq.queue':
      return mergeQueue(targetRaw, sourceRaw)
    default:
      return null
  }
}
