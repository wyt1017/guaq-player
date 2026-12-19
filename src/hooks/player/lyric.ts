// 歌词模块（重构 P1 步骤 3）。
//
// 从 usePlayer.ts 抽出：LRC 解析（纯函数，零依赖）与歌词拉取（依赖 transport）。
// 上层（usePlayer 的 loadAndPlay）只调用 fetchLyrics，不再感知 LRC 文本格式与容错细节。
import { musicJson, MUSIC_TOKEN } from './transport'
import type { LyricLine, MusicSource } from './types'

/** 时间标签：[mm:ss]、[mm:ss.xxx]、[mm:ss.xx]（小数点或冒号分隔小数） */
const TIME_TAG = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g
/** offset 标签：[offset:-123] 或 [offset:500]，单位毫秒 */
const OFFSET_TAG = /\[offset:\s*(-?\d+)\s*\]/i

/**
 * 歌词首部的制作人员信息行。上游歌词常把这些做成带 `[00:00.00]` 的「歌词行」，
 * 例如「作词 : xxx」「制作人 : xxx」，于是它们会排在最前面被当成开场歌词显示。
 * 只匹配「字段名 + 分隔符」这种固定形态，避免误杀真正以这些词开头的歌词。
 */
const CREDIT_LINE =
  /^(作词|作曲|编曲|制作人|出品|监制|混音工程|混音|母带|录音工程|录音助理|录音|吉他|贝斯|鼓|键盘|和声编写|和声|合声编写|合声|弦乐|发行|策划|统筹|封面|OP|SP|词|曲)\s*[:：]/i

/** 网易 v1 部分曲目 / 制作信息行返回 JSON 句子格式：`{"t": 毫秒, "c": [{"tx": "文本"}, ...]}`。
    这类行没有 `[mm:ss]` 标签，按 LRC 标签解析会整行丢掉 —— 个别曲目正文恰好是这个格式，
    表现就是「歌词缺段」。这里单独识别并把 `c.tx` 拼成整句。 */
function tryParseJsonLine(raw: string): { time: number; text: string } | null {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{')) return null
  try {
    const obj = JSON.parse(trimmed) as { t?: unknown; c?: unknown }
    if (typeof obj.t !== 'number' || !Array.isArray(obj.c)) return null
    const text = obj.c
      .map((x) => String((x as { tx?: unknown } | null)?.tx ?? ''))
      .join('')
      .trim()
    if (!text) return null
    return { time: obj.t / 1000, text }
  } catch {
    return null
  }
}

/**
 * 解析 LRC 文本，返回**未套用 offset 的原始时间轴**与检测到的 offset（秒）。
 *
 * 拆出这一层是为了译文对齐：服务端 tlyric 通常不带自己的 offset 标签，
 * 若主词与译文各自套用自己的 offset（主词平移、译文不平移），两段就会整段错位。
 * 故由 fetchLyrics 统一套用「主词的 offset」，见下方注释。
 */
function parseRaw(lrc: string): { lines: LyricLine[]; offset: number } {
  const lines: LyricLine[] = []
  let offset = 0
  let offsetMatched = false
  for (const raw of lrc.split(/\r?\n/)) {
    if (!offsetMatched) {
      const om = raw.match(OFFSET_TAG)
      if (om) {
        offset = Number(om[1]) / 1000
        offsetMatched = true
      }
    }
    // JSON 句子行先于 LRC 标签解析：同样走制作信息行过滤，不把 credits 当歌词
    const jsonLine = tryParseJsonLine(raw)
    if (jsonLine) {
      if (jsonLine.text && !CREDIT_LINE.test(jsonLine.text)) {
        lines.push({ time: jsonLine.time, text: jsonLine.text })
      }
      continue
    }
    const times: number[] = []
    TIME_TAG.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = TIME_TAG.exec(raw))) {
      const frac = (m[3] ?? '0').padEnd(3, '0').slice(0, 3)
      times.push(Number(m[1]) * 60 + Number(m[2]) + Number(frac) / 1000)
    }
    const text = raw.replace(/\[[^\]]*\]/g, '').trim()
    if (!text || times.length === 0) continue
    // 制作人员信息行不是歌词：跳过，否则会带着 [00:00.00] 排在歌词最前面
    if (CREDIT_LINE.test(text)) continue
    for (const t of times) lines.push({ time: t, text })
  }
  return { lines, offset }
}

/**
 * 解析 LRC 文本。支持一行多时间标签（如 `[00:12.34][01:20.00]词`）、
 * `[mm:ss]` 与 `[mm:ss.xxx]` 两种小数分隔，按时间升序返回。
 *
 * 额外解析 `[offset:±ms]` 全局偏移：部分歌词（尤其日韩/翻唱）会带这个标签，
 * 表示整首歌词需整体提前或延后若干毫秒——忽略它正是「歌词有时不同步」的常见根因。
 * 偏移量已并入每行 time，同时作为第二返回值给出供调用方参考。
 */
export function parseLyric(lrc: string): { lines: LyricLine[]; offset: number } {
  const { lines, offset } = parseRaw(lrc)
  return { lines: lines.map((l) => ({ ...l, time: l.time + offset })), offset }
}

/** 译文与主词时间戳的对齐容差（秒）。同源两份歌词通常完全一致，留一点余量 */
const TRANS_TOLERANCE = 0.35

/**
 * 把译文按时间戳贴到主词行上（原地写入 line.trans）。
 * 双指针单趟：两份都已按时间升序，逐行推进译文游标，命中即消费并前移，
 * 避免 O(n²) 查找，也不会让同一句译文被重复贴到多行。
 */
function attachTrans(lines: LyricLine[], trans: LyricLine[]): void {
  if (trans.length === 0) return
  let j = 0
  for (const line of lines) {
    while (j < trans.length && trans[j].time < line.time - TRANS_TOLERANCE) j++
    if (j >= trans.length) break
    if (Math.abs(trans[j].time - line.time) <= TRANS_TOLERANCE) {
      line.trans = trans[j].text
      j++
    }
  }
}

/**
 * 拉取歌词；失败（网络/上游无词）静默回退空数组，由界面显示「暂无歌词」。
 *
 * 服务端 `lrc` 接口返回：`lyric`（行级主词）、`tlyric`（行级译文）。
 * 本应用统一采用**行级**歌词，当前行整行变亮（行内逐字点亮效果已移除），
 * 不引入任何逐字/逐词数据，保证所有曲目表现一致。
 */
export async function fetchLyrics(
  id: number | string,
  source: MusicSource = 'netease',
): Promise<LyricLine[]> {
  try {
    const json = await musicJson<{ lyric?: string; tlyric?: string }>({
      server: source,
      type: 'lrc',
      id: String(id),
      token: MUSIC_TOKEN,
    })

    const main = parseRaw(json.lyric ?? '')
    const offset = main.offset
    const lines = main.lines
      .map((l) => ({ ...l, time: l.time + offset }))
      .sort((a, b) => a.time - b.time)

    // 译文：必须与主词用**同一时间基准**（主词的 offset 已并入 line.time）
    const trans = parseRaw(json.tlyric ?? '').lines.map((l) => ({
      time: l.time + offset,
      text: l.text,
    }))
    attachTrans(lines, trans)
    return lines
  } catch {
    return []
  }
}
