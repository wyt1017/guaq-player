/**
 * 桌面环境下把远端媒体地址转成可安全用于 canvas / <audio> 的同源地址。
 *
 * 为什么需要：网易云 CDN 不返回 CORS 头，而取色引擎要把封面画进 canvas
 * 再 getImageData —— 跨源图片会污染画布并抛 SecurityError。Web 预览时没有
 * 主进程可依赖，保持直连即可（colorEngine 内已有 FALLBACK 兜底）。
 */
export function coverUrl(url: string | undefined): string {
  if (!url) return ''
  const guaq = typeof window !== 'undefined' ? window.guaq : undefined
  return guaq?.isDesktop ? guaq.mediaUrl(url) : url
}
