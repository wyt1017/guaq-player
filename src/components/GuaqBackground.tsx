/** 整页氛围层：三团随歌漂移的径向渐变，--guaq-pulse 由频谱能量驱动 */
export default function GuaqBackground() {
  return (
    <div className="guaq-bg" aria-hidden="true">
      <div className="blob blob-a" />
      <div className="blob blob-b" />
      <div className="blob blob-c" />
    </div>
  )
}
