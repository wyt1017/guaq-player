/**
 * 桌面环境下把远端媒体地址转成可安全用于 canvas / <audio> 的同源地址。
 *
 * 为什么需要：网易云 CDN 不返回 CORS 头，而取色引擎要把封面画进 canvas
 * 再 getImageData —— 跨源图片会污染画布并抛 SecurityError。Web 预览时没有
 * 主进程可依赖，保持直连即可（colorEngine 内已有 FALLBACK 兜底）。
 *
 * 这里同时承担「封面图补尺寸」的职责，因为它是**所有**封面渲染的唯一入口：
 * 列表缩略图、唱片套、全屏模糊铺底都写 `<img src={coverUrl(…)}>`，
 * 取色引擎（useCoverPalette）也走这里。改这一处即全覆盖，并且顺带修好了
 * localStorage 里早先存下的、不带尺寸参数的旧封面地址。
 */

/**
 * 网易云封面原图的体积是不可控的：`al.picUrl` 给的是**原图**直链，不带任何尺寸
 * 参数。实测某专辑原图 8,633,854 字节（8.23MB），恰好越过封面代理 8MB 上限
 * （MAX_PROXY_BYTES）被 413 拒掉 —— 主进程日志表现为
 * `[stream] proxy 拒绝(响应过大)`，而那首歌整块封面区域就是空白。
 * 补 `?param=500y500` 后同一张图 588,428 字节，小 14 倍。
 *
 * 尺寸取 500 的依据（同一张图实测）：200→108KB、300→228KB、500→588KB、
 * 1024→2.25MB。封面的实际用途只有 ~400px 的唱片套与全屏高斯模糊铺底，
 * 500px 对两者都够（模糊铺底本来就看不出细节），再往上纯属浪费带宽。
 */
const NETEASE_COVER_PARAM = '500y500'

/**
 * 给网易云图床地址补尺寸参数。
 * 非网易云图床原样返回：腾讯 `y.gtimg.cn` 直链自带 `R300x300`、酷狗已把
 * `{size}` 占位符替换为 240，都不需要也不应再动。
 */
function withNeteaseCoverSize(url: string): string {
  if (!/music\.126\.net/i.test(url)) return url
  // 上游已带 param 时尊重原值，避免拼成 `?param=300y300&param=500y500`
  if (/[?&]param=/i.test(url)) return url
  return `${url}${url.includes('?') ? '&' : '?'}param=${NETEASE_COVER_PARAM}`
}

/**
 * 只补尺寸、**不做协议包装**的封面地址（保持 http/https）。
 *
 * 给需要「自己下载封面二进制」的调用方使用：Media Session 的 `artwork[].src`
 * 只认 http/https/data/blob，不认 `guaq-media://`，所以不能走 `coverUrl()`。
 * 但同样**必须**补尺寸——见下方 MediaImage 超长 URL 的说明。
 */
export function sizedCoverUrl(url: string | undefined): string {
  if (!url) return ''
  return withNeteaseCoverSize(url)
}

export function coverUrl(url: string | undefined): string {
  if (!url) return ''
  const sized = withNeteaseCoverSize(url)
  const guaq = typeof window !== 'undefined' ? window.guaq : undefined
  return guaq?.isDesktop ? guaq.mediaUrl(sized) : sized
}
