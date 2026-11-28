// 「按歌名+歌手+时长」跨源取源的统一契约（可插拔源的最小接口）。
//
// 为什么需要这层：取源链路里每加一个「按元信息去别处找这首歌」的来源（酷我、将来的其他），
// 都要动 `handleMusicRequest` 的 url 分支——分支越加越长，且每个源各自实现一遍
// 严格匹配、体积体检、超时降级，口径迟早漂移。
//
// 现在新源只需要：
//   1. 在 `server/sources/` 下加一个文件，实现 `MetaSource.resolve()`；
//   2. 在 `registry.ts` 的数组里加一行；
//   3. 不需要改 `music.ts`。
//
// 依赖注入而不是 import：`assertPublic` / `isPreview` 住在 `music.ts` 里（与取源主链路强耦合），
// 让 source 反向 import 会形成 `music → source → music` 的循环。用 deps 传入既断开循环，
// 也让单个 source 可以脱离宿主做测试。
export interface MetaQuery {
  /** 歌名（上游原始标题，保留括号里的版本信息） */
  name: string
  /** 歌手串（可能是「A/B」或「A&Bi」） */
  artist: string
  /** 时长（秒）；0 = 未知 */
  duration: number
}

export interface MetaHit {
  url: string
  /** 码率（kbps）；未知传 0 —— 体检会按「码率未知」的宽松分支判 */
  br: number
  /** 已知体积（字节）；0 = 未知，由调用方再体检 */
  size: number
}

/** 宿主能力：源不该自己实现 SSRF 复检与片段判定 */
export interface SourceDeps {
  /** 目标 URL 解析后是否公网（DNS rebinding 防护） */
  assertPublic: (url: string) => Promise<boolean>
  /** 字节数是否像试听片段 */
  isPreview: (len: number, durationSec: number, brKbps?: number) => boolean
}

export interface MetaSource {
  /** 渠道名，会写进取源日志的 `via`（如 'kuwo'） */
  id: string
  /**
   * 这个源会不会给出试听片段。
   *
   * 目前只有酷我（完整文件、码率浮动），所以是 false；保留字段是因为将来若接入
   * 「只给 30s」的源，主链路需要知道「拿到 url 不等于拿到完整曲」。
   */
  mayPreview?: boolean
  /** 匹配不到 / 失败一律返回 null（源必须失败静默，不能抛） */
  resolve(q: MetaQuery, deps: SourceDeps): Promise<MetaHit | null>
}
