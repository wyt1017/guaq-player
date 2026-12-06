// 跨源兜底源的注册表。
//
// 加一个新源的全部工作：
//   1. 在 `server/sources/` 下新建文件，导出实现 `MetaSource` 的对象；
//   2. 在下面的数组里加一行（按希望的尝试顺序）；
//   3. 不需要改 `handleMusicRequest`。
//
// 当前只有一个源（酷我）。B 站源（bilibili）已禁用：
//   它「标题包含曲名 + 歌手子串包含」的匹配过松，对非热门歌手命中的几乎全是
//   翻唱/现场/搬运/reaction（乐队谱、现场首唱、语录版、直播演唱、歌词搬运…），
//   而非原版音源——用户反馈「很多歌播的不是原唱」。这类形式无法靠标记词穷举，
//   故整体禁用（宁缺毋滥）。bilibili.ts 文件保留未删，重新启用前必须先收严甄别。
//   · 酷我（kuwo）——完整 mp3，中文曲覆盖好，但只给 ~139~180kbps。
//
// **并发而不是串行**（v1.12.2 起）：
//   旧实现是 `for … await` 逐个试，于是「酷我 8s 超时 + B 站 6s」最坏要等 14s——
//   而这条 lane 在 `handleMusicRequest` 里是**提前发起、末尾才 await** 的兜底，
//   它慢一点就会把「本来 1 秒能出声」的歌拖成十几秒（用户反馈过日推生成近 8 秒，
//   其中可播性探测就是逐首走这里）。
//   现在所有源同时发起，**谁先给出通过自检的结果就用谁**：两个源各自都做严格版本
//   甄别（不是「同名异传」的那种宽松召回），因此竞速不会牺牲准确性。
//   顺序语义退化为「同时开始」——数组顺序只用于调试阅读，不再影响等待时间。
import { kuwoSource } from './kuwo'
import type { MetaHit, MetaQuery, MetaSource, SourceDeps } from './types'

export type { MetaHit, MetaQuery, MetaSource, SourceDeps } from './types'

export const META_SOURCES: MetaSource[] = [kuwoSource]

/**
 * 单个源的调用包装：**任何异常都吞掉**。
 * 兜底链的存在意义就是「你挂了还有别人」，不能让某个源的实现 bug 把整条取源弄失败。
 */
function callSource(
  source: MetaSource,
  q: MetaQuery,
  deps: SourceDeps,
): Promise<(MetaHit & { via: string }) | null> {
  return source
    .resolve(q, deps)
    .then((hit) => (hit?.url ? { ...hit, via: source.id } : null))
    .catch((e) => {
      console.debug(`[dbg] 跨源 ${source.id} 失败：${String(e).slice(0, 80)}`)
      return null
    })
}

/**
 * 并发发起所有源，返回第一个命中的；全部落空返回 null。
 *
 * 注意：命中后其余源的 Promise 仍在飞（它们不会被打断），这里只是不再等它们。
 * 不引入 AbortSignal 是刻意的——源的契约没有 signal，且这些请求都有各自的超时，
 * 多跑一两秒的空请求换来「不因为竞速改动而重写两个源的签名」是划算的。
 */
export async function resolveByMetaSources(
  q: MetaQuery,
  deps: SourceDeps,
): Promise<(MetaHit & { via: string }) | null> {
  const tasks = META_SOURCES.map((s) => callSource(s, q, deps))
  if (!tasks.length) return null

  return await new Promise((resolve) => {
    let left = tasks.length
    let done = false
    for (const t of tasks) {
      void t.then((hit) => {
        left -= 1
        if (!done && hit) {
          done = true
          resolve(hit)
          return
        }
        if (left === 0 && !done) {
          done = true
          resolve(null)
        }
      })
    }
  })
}
