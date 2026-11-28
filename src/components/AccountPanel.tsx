import { useState } from 'react'
import { Cloud, Download, LogIn, LogOut, RefreshCw, Trash2, Upload } from 'lucide-react'
import type { useAccount } from '../hooks/useAccount'
import type { useCloudSync } from '../hooks/useCloudSync'
import { cloudBridge } from '../lib/cloud'
import { importLibrary } from '../hooks/player/library'
import { useConfirm } from '../hooks/useConfirm'
import { collectPrefs, applyPrefs } from '../lib/prefsBackup'

interface AccountPanelProps {
  account: ReturnType<typeof useAccount>
  sync: ReturnType<typeof useCloudSync>
  /** 本地收藏与歌单，供「备份到云端」使用 */
  favorites: unknown[]
  playlists: unknown[]
  /** 未登录时点「登录 / 注册」打开同一个弹窗（网页端登录是可选的） */
  onOpenAccount?: () => void
}

function relTime(ts: number | null): string {
  if (!ts) return '尚未同步'
  const diff = Math.max(0, Date.now() - ts)
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  return `${Math.floor(diff / 3_600_000)} 小时前`
}

/**
 * 设置页「账号与数据」区块（原统计页底部，现搬到设置页）。
 *
 * 为什么不在统计页保留一份：账号面板里能做的操作只有「看同步状态 / 立即同步 /
 * 退出」，它不属于「听歌统计」这个视图；设置页是更自然的归属。统计页只留一个
 * 「打开设置」入口，避免同一个面板在应用里出现两份。
 *
 * 注意：桌面端的登录/注册仍由启动门禁（LoginGate）负责，这里不重复表单与校验；
 * 网页端登录是可选能力，未登录时只放一个「登录 / 注册」按钮，点击后打开 App 里
 * 同一个 LoginGate 弹窗 —— 两处共用一套校验，不会漂移。
 */
export default function AccountPanel({
  account,
  sync,
  favorites,
  playlists,
  onOpenAccount,
}: AccountPanelProps) {
  const { state } = account
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [nickname, setNickname] = useState('')
  const { confirm, dialog } = useConfirm()

  const doSaveNickname = async () => {
    setError('')
    setNotice('')
    const bridge = cloudBridge()
    if (!bridge) return
    const name = nickname.trim()
    if (!name) {
      setError('昵称不能为空')
      return
    }
    if (name.length > 24) {
      setError('昵称最多 24 个字符')
      return
    }
    setBusy(true)
    try {
      const res = await bridge.pushProfile({ nickname: name })
      if (res.ok) setNotice(`昵称已保存为「${name}」`)
      else setError(res.error ?? '保存失败')
    } finally {
      setBusy(false)
    }
  }

  const doBackup = async () => {
    setError('')
    setNotice('')
    const bridge = cloudBridge()
    if (!bridge) return
    setBusy(true)
    try {
      const prefs = collectPrefs()
      const res = await bridge.pushBlob({ favorites, playlists, prefs })
      // 说明「覆盖」而不是「追加」：云端只保留一份备份，传新的就把旧的顶掉。
      // 之前的文案写「已备份」，容易让人以为旧备份还在。
      if (res.ok) {
        setNotice(
          `已覆盖云端备份：${favorites.length} 首收藏、${playlists.length} 个歌单、${
            Object.keys(prefs).length
          } 项偏好设置`,
        )
      } else setError(res.error ?? '备份失败')
    } finally {
      setBusy(false)
    }
  }

  const doSync = async () => {
    setError('')
    setNotice('')
    await sync.pushNow(true)
    setNotice('已立即同步今日时长')
  }

  /** 手动回填：把本机所有历史天数补到云端（自动回填每台设备每账号只跑一次） */
  const doBackfill = async () => {
    setError('')
    setNotice('')
    setBusy(true)
    try {
      const r = await sync.backfillNow()
      if (!r.ok) setError(r.error ?? '回填失败')
      else if (!r.uploaded) setNotice('本机没有可上传的历史记录')
      else setNotice(`已上传 ${r.uploaded} 天的历史记录（覆盖写，重复上传不会翻倍）`)
    } finally {
      setBusy(false)
    }
  }

  /**
   * 退出登录。风险低（本地数据全在），但后果是「要重新输密码」，
   * 所以仍然要问一句 —— 免得点错之后还要去回忆密码。
   */
  const doSignOut = async () => {
    const sure = await confirm({
      title: '退出登录',
      lines: [
        '退出后回到登录界面，需要重新输入用户名和密码。',
        '本机的听歌记录、收藏与歌单都会保留，下次登录同一账号可继续使用。',
      ],
      confirmText: '退出',
    })
    if (!sure) return
    setError('')
    setNotice('')
    await account.signOut()
  }

  /**
   * 注销：删除云端数据。
   *
   * 两次确认是故意的 —— 这是本应用唯一不可逆的操作，而且它删的是
   * 「用户看不见的云端那份」，误触后连痕迹都找不回来。
   * 删除成功后立刻登出：否则界面还停在「已登录」，而云端已经空了。
   */
  const doPurge = async () => {
    setError('')
    setNotice('')
    const first = await confirm({
      title: '注销并删除云端数据',
      lines: [
        '将永久删除你在云端的：听歌时长记录、收藏与歌单备份、昵称。',
        '本机的数据不受影响；账号仍可登录，但云端会是空的。',
      ],
      confirmText: '继续',
      danger: true,
    })
    if (!first) return
    const second = await confirm({
      title: '最后确认',
      lines: ['这次删除无法恢复，也没有回收站。', '删除后，换设备登录将看不到任何历史数据。'],
      confirmText: '确认删除',
      cancelText: '我再想想',
      danger: true,
    })
    if (!second) return

    const bridge = cloudBridge()
    if (!bridge) return
    setBusy(true)
    try {
      const res = await bridge.purge()
      if (!res.ok) {
        setError(res.error ?? '删除失败')
        return
      }
      setNotice('云端数据已删除')
      await account.signOut()
    } finally {
      setBusy(false)
    }
  }

  /**
   * 从云端恢复收藏与歌单。
   *
   * 为什么只恢复收藏/歌单、不恢复听歌统计：云端 guaq_daily 存的是**每天的聚合数字**
   * （总秒数 / 次数 / 时段桶），没有「哪天听了哪首」的曲目明细 —— 而本地统计
   * 是按 (日期, 曲目) 存的。没有曲目主键就没法还原成统计页能显示的结构，
   * 硬凑只能造出一条「未知歌曲」的假记录，把统计页污染掉。
   * 所以跨设备的听歌统计不做合并，本地统计始终代表「这台机器上实际听了什么」。
   */
  const doRestore = async () => {
    // 恢复会改写本地收藏/歌单，先让人明确知道「改什么、不改什么」再动手
    const sure = await confirm({
      title: '从云端恢复',
      lines: ['会用云端备份补齐本机缺少的收藏与歌单。', '本机已有的内容不会被删除，也不会被覆盖。'],
      confirmText: '开始恢复',
    })
    if (!sure) return
    setError('')
    setNotice('')
    const bridge = cloudBridge()
    if (!bridge) return
    setBusy(true)
    try {
      const res = await bridge.pull()
      if (!res.ok) {
        setError(res.error ?? '恢复失败')
        return
      }
      const blob = res.data?.blob
      if (!blob) {
        setNotice('云端还没有备份。先在旁边点一次「备份收藏与歌单」')
        return
      }
      const r = importLibrary({ favorites: blob.favorites, playlists: blob.playlists })
      // 偏好直接写回 localStorage：五个 store 都在模块加载时取初值，
      // 所以这里不谎称「已生效」，明确告诉用户需要重载
      const prefCount = applyPrefs(blob.prefs)

      const parts: string[] = []
      if (r.addedFavorites) parts.push(`${r.addedFavorites} 首收藏`)
      if (r.addedPlaylists) parts.push(`${r.addedPlaylists} 个歌单`)
      if (r.addedSongs) parts.push(`${r.addedSongs} 首入单`)
      if (prefCount) parts.push(`${prefCount} 项偏好设置（重新打开后生效）`)

      if (parts.length === 0) {
        setNotice('云端备份与本地一致，没有需要补的内容')
      } else {
        setNotice(`已恢复：${parts.join('、')}。本地原有内容未被改动。`)
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="stats-panel glass-soft account-panel">
      <header className="panel-head">
        <h2 className="panel-title">
          <Cloud size={14} strokeWidth={2} />
          云端同步
        </h2>
        <p className="panel-sub">
          {state.loggedIn
            ? `${state.username || '已登录'} · 最近上报 ${relTime(sync.lastPushAt)}`
            : '当前未登录，数据只存在本机'}
        </p>
      </header>

      <div className="account-panel-body">
        {!state.loggedIn ? (
          <div className="account-signin">
            <p className="account-signin-hint">
              当前未登录。登录后可把听歌时长与收藏备份到云端；本机记录始终保留。
            </p>
            <button
              type="button"
              className="account-btn primary"
              disabled={!onOpenAccount}
              onClick={() => onOpenAccount?.()}
            >
              <LogIn size={14} strokeWidth={2} />
              登录 / 注册
            </button>
          </div>
        ) : (
          <>
            <dl className="account-kv">
              <dt>用户 ID</dt>
              <dd className="account-uid">{state.uid || '—'}</dd>
              <dt>登录有效期</dt>
              <dd>{state.expiresAt ? new Date(state.expiresAt).toLocaleString() : '—'}</dd>
            </dl>

            {/* 昵称只用于展示，不参与登录：改它不需要重新认证，也不影响账号身份 */}
            <div className="account-nickname">
              <input
                value={nickname}
                maxLength={24}
                placeholder="设置昵称"
                onChange={(e) => setNickname(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void doSaveNickname()
                }}
              />
              <button
                type="button"
                className="account-btn"
                disabled={busy}
                onClick={() => void doSaveNickname()}
              >
                保存
              </button>
            </div>

            <div className="account-actions">
              <button
                type="button"
                className="account-btn"
                disabled={busy}
                onClick={() => void doSync()}
              >
                <RefreshCw size={14} strokeWidth={2} />
                立即同步时长
              </button>
              <button
                type="button"
                className="account-btn"
                disabled={busy}
                onClick={() => void doBackup()}
              >
                <Cloud size={14} strokeWidth={2} />
                备份收藏与歌单
              </button>
              <button
                type="button"
                className="account-btn"
                disabled={busy}
                onClick={() => void doRestore()}
              >
                <Download size={14} strokeWidth={2} />
                从云端恢复
              </button>
              <button
                type="button"
                className="account-btn"
                disabled={busy}
                onClick={() => void doBackfill()}
              >
                <Upload size={14} strokeWidth={2} />
                上传本机历史
              </button>
              <button
                type="button"
                className="account-btn ghost"
                disabled={busy}
                onClick={() => void doSignOut()}
              >
                <LogOut size={14} strokeWidth={2} />
                退出登录
              </button>
              <button
                type="button"
                className="account-btn danger"
                disabled={busy}
                onClick={() => void doPurge()}
              >
                <Trash2 size={14} strokeWidth={2} />
                注销并删除云端数据
              </button>
            </div>
          </>
        )}
      </div>

      {sync.lastError && <p className="account-error">上报失败：{sync.lastError}</p>}
      {notice && <p className="account-notice">{notice}</p>}
      {error && <p className="account-error">{error}</p>}

      {state.loggedIn && (
        <p className="account-foot">
          听歌时长每 5 分钟自动同步一次，切到后台时会立即补报一次；本机记录始终是最完整的。
          「从云端恢复」只补齐本机缺少的收藏、歌单与偏好设置，<b>不会覆盖或删除</b>你现有的内容。
          「备份」会用当前内容替换云端那份旧备份。
          听歌统计不跨设备合并：每台设备的统计只代表本机实际播放。
        </p>
      )}

      {dialog}
    </section>
  )
}
