// 酷狗「今日风格日推」的标签表与选择策略（纯函数，零 IO）。
//
// 为什么要这张表：本地曲库没有 genre 字段，原先的曲风判断是「历史曲目 ∩ 4 个网易官方榜」，
// 只有说唱/欧美/电音/古典——听华语流行的用户亲和度恒为 0，曲风通道一首候选都给不出来。
// 酷狗的风格日推直接给了 18 个风格标签（每个标签每天 28~30 首），覆盖华语流行/国风/ACG/
// 摇滚/民谣等全部主流方向，且匿名可用。
//
// 分工：本文件只负责「今天用哪几个标签」，取数在 server/kugou.ts，编排在 dailyRecommend.ts。
// 这样标签策略可以单独跑断言（scripts/daily-verify.mjs），不需要网络。
import type { Song } from '../hooks/player/types'

export interface KugouTag {
  id: string
  label: string
  /** 被抽中的相对权重：主流方向高、小众方向低，但不为 0（保留探索） */
  weight: number
}

/**
 * 风格标签（上游 `tagids` 的 S 系列）。
 *
 * 权重不是「重要程度」，而是「随机轮换时的机会大小」：华语流行几乎对所有中文用户都成立，
 * 给 6；乡村/爵士/古典这类小众方向给 1，仍会被抽到，但不会把一整批拖成冷门合集。
 */
export const KUGOU_STYLE_TAGS: KugouTag[] = [
  { id: 'S14', label: '华语流行', weight: 6 },
  { id: 'S15', label: '粤语流行', weight: 2 },
  { id: 'S19', label: '网络流行', weight: 1 },
  { id: 'S2', label: '国风', weight: 3 },
  { id: 'S5', label: '民谣', weight: 3 },
  { id: 'S11', label: '摇滚', weight: 2 },
  { id: 'S4', label: '嘻哈', weight: 2 },
  { id: 'S3', label: '电子', weight: 2 },
  { id: 'S10', label: 'ACG', weight: 2 },
  { id: 'S7', label: 'R&B', weight: 2 },
  { id: 'S17', label: '日语流行', weight: 2 },
  { id: 'S18', label: '英语流行', weight: 3 },
  { id: 'S16', label: '韩语流行', weight: 1 },
  { id: 'S9', label: 'DJ', weight: 1 },
  { id: 'S20', label: '纯音乐', weight: 1 },
  { id: 'S6', label: '爵士', weight: 1 },
  { id: 'S12', label: '古典乐', weight: 1 },
  { id: 'S8', label: '乡村', weight: 1 },
]

/** 语种标签（L 系列）：暂未参与自动选择，保留给「按语种纠偏」或手动选标签时用 */
export const KUGOU_LANG_TAGS: KugouTag[] = [
  { id: 'L1', label: '国语', weight: 1 },
  { id: 'L2', label: '英语', weight: 1 },
  { id: 'L5', label: '粤语', weight: 1 },
  { id: 'L4', label: '韩语', weight: 1 },
  { id: 'L3', label: '日语', weight: 1 },
  { id: 'L11', label: '泰语', weight: 1 },
]

const LABEL_OF = new Map<string, string>(
  [...KUGOU_STYLE_TAGS, ...KUGOU_LANG_TAGS].map((t) => [t.id, t.label]),
)

/** 标签 id → 展示名（未知 id 原样返回，便于日志排查） */
export function kugouTagLabel(id: string): string {
  return LABEL_OF.get(id) ?? id
}

/**
 * 按权重无放回抽 `n` 个（权重开平方压低头部，保证「大概率但不是必然」）。
 *
 * 与 `recommend.weightedSample` 同思路，但这里不 import 它：本模块要能被单独打包做断言，
 * 少一条依赖就少一种「测试因为别处的改动而挂」的可能。
 */
function sampleTags(pool: KugouTag[], n: number, rand: () => number): KugouTag[] {
  const rest = pool.map((t) => ({ t, w: Math.sqrt(Math.max(0, t.weight)) }))
  const out: KugouTag[] = []
  while (out.length < n && rest.length > 0) {
    const total = rest.reduce((s, x) => s + x.w, 0)
    let r = rand() * total
    let idx = rest.length - 1
    for (let i = 0; i < rest.length; i++) {
      r -= rest[i].w
      if (r <= 0) {
        idx = i
        break
      }
    }
    out.push(rest[idx].t)
    rest.splice(idx, 1)
  }
  return out
}

/**
 * 「带语种含义」的风格标签。
 *
 * 轮换时要避开：主标签已经定了语种方向（华语 / 英语），再随机掺进「粤语流行」「日语流行」
 * 会让一批日推里同时出现国语、粤语、日语——听起来像随机拼盘而不是「换换口味」。
 * 实测：中文用户被轮到「粤语流行」时，前 10 首里会出现 Gareth.T、容祖儿这类粤语歌，
 * 与整批国语抒情歌完全脱节。语种纠偏应该是**独立的一维**，不是靠随机撞。
 */
const LANG_STYLE_IDS = new Set(['S14', 'S15', 'S16', 'S17', 'S18'])

/**
 * 不参与随机轮换的风格。
 *
 * - `S9` DJ：这个标签下大量是「DJ版」「Remix」，不是原曲，听感上就是「被改过的歌」；
 * - `S20` 纯音乐：日推整批以人声歌为主，混进纯器乐会显得突兀，且标题过滤（`isNonVocalTitle`）
 *   拦不住真正的器乐曲目（它们标题里没有「纯音乐」字样）。
 *
 * 两者仍保留在 `KUGOU_STYLE_TAGS` 里：将来做「按标签手动挑选」或「专注模式」时要用。
 */
const NO_ROTATE_IDS = new Set(['S9', 'S20'])

/**
 * 选出本批要拉的风格标签。
 *
 * @param zhRatio 历史曲目里「含中文字符」的占比（0~1），来自 `buildTasteProfile`
 * @param rand    召回用的种子 PRNG（`day#salt#guaq-recall`）——同一批次结果稳定，
 *                换一批会换标签，这是「换一批真的换血」的一半
 * @param count   标签数，默认 3（3 × 30 首 = 90 首候选，够填 4 个曲风位且有余量）
 *
 * 首位是「主语言方向」的确定性选择：中文占比 ≥ 0.35 用华语流行，否则用英语流行。
 * 阈值取 0.35 而不是 0.5：中文用户的收听里常混着英文歌名/合作曲，0.5 会误判成外语用户。
 * 其余位只在**非语种风格**里随机（`LANG_STYLE_IDS`）：这样整批的语种保持一致，
 * 变的只是曲风（民谣/摇滚/国风/ACG…），换一批的感觉是「换个方向」，不是「换个人群」。
 */
export function pickKugouTags(zhRatio: number, rand: () => number, count = 3): KugouTag[] {
  const base = KUGOU_STYLE_TAGS.find((t) => t.id === (zhRatio >= 0.35 ? 'S14' : 'S18'))
  const rest = KUGOU_STYLE_TAGS.filter(
    (t) => t.id !== base?.id && !LANG_STYLE_IDS.has(t.id) && !NO_ROTATE_IDS.has(t.id),
  )
  const picked = sampleTags(rest, Math.max(0, count - (base ? 1 : 0)), rand)
  return base ? [base, ...picked] : picked
}

/**
 * 从酷狗返回的曲目里剔除「明显不是一首歌」的条目。
 *
 * 上游偶尔混进整张专辑的试听拼接、十几秒的间奏片段；时长过短的直接丢，
 * 既避免占位，也避免用户在日推里点开一个 8 秒的东西。
 */
export function isUsableKugouSong(s: Song): boolean {
  if (!s.id || !s.name) return false
  if (s.duration && s.duration < 45) return false
  return true
}
