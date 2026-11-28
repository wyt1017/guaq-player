// 跨源兜底源的注册表。
//
// 加一个新源的全部工作：
//   1. 在 `server/sources/` 下新建文件，导出实现 `MetaSource` 的对象；
//   2. 在下面的数组里加一行（按希望的尝试顺序）；
//   3. 不需要改 `handleMusicRequest`。
//
// 顺序有意义：数组靠前的先试，靠后的承担兜底。当前只有酷我，它排在网易云系三条之后、
// 同名重搜之前（见 music.ts 的 lanes 注释）。
import { kuwoSource } from './kuwo'
import type { MetaHit, MetaQuery, MetaSource, SourceDeps } from './types'

export type { MetaHit, MetaQuery, MetaSource, SourceDeps } from './types'

export const META_SOURCES: MetaSource[] = [kuwoSource]

/**
 * 按注册顺序逐个尝试，返回第一个命中的源。
 *
 * 失败静默：任一 source 抛异常只跳过它，继续下一个——兜底链的存在意义就是「你挂了还有别人」，
 * 不能因为某个源的实现 bug 把整条取源弄失败。
 */
export async function resolveByMetaSources(
  q: MetaQuery,
  deps: SourceDeps,
): Promise<(MetaHit & { via: string }) | null> {
  for (const source of META_SOURCES) {
    try {
      const hit = await source.resolve(q, deps)
      if (hit?.url) return { ...hit, via: source.id }
    } catch (e) {
      console.debug(`[dbg] 跨源 ${source.id} 失败：${String(e).slice(0, 80)}`)
    }
  }
  return null
}
