import { useState } from 'react'
import { Cloud, Download, Loader2, LogIn, LogOut, RefreshCw, Trash2, Upload } from 'lucide-react'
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
  /**
   * 哪个按钮正在跑。除了统一禁用（busy），还要让**那个按钮自己**显示转圈 + 进度文案 ——
   * 云端操作动辄一两秒，只把按钮变灰，用户会以为没点上。
   */
  const [busyKey, setBusyKey] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [nickname, setNickname] = useState('')
  const { confirm, dialog } = useConfirm()

  /** 统一进出：保证 setBusy 与 busyKey 不会失配（失配会出现「一直转圈」） */
  const begin = (key: string) => {
    setBusy(true)
    setBusyKey(key)
  }
  const end = () => {
    setBusy(false)
    setBusyKey('')
  }
  /** 按钮里的小转圈（只在该按钮自己忙的时候出现） */
  const spin = (key: string) =>
    busyKey === key ? <Loader2 size={14} className="acc-spin" /> : null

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
    begin('nickname')
    try {
      const res = await bridge.pushProfile({ nickname: name })
      if (res.ok) setNotice(`昵称已保存为「${name}」`)
      else setError(res.error ?? '保存失败')
    } finally {
      end()
    }
  }

  const doBackup = async () => {
    setError('')
    setNotice('')
    const bridge = cloudBridge()
    if (!bridge) return
    const prefs = collectPrefs()
    const prefCount = Object.keys(prefs).length
    const emptyLocal = favorites.length === 0 && playlists.length === 0
    // 云端只保留一份备份，pushBlob 是整包覆盖写（不是追加）—— 覆盖前必须让用户看清
    // 将用什么替换什么。本机为空时继续会清空云端备份，单独用危险样式强调。
    const sure = await confirm({
      title: emptyLocal ? '本机没有收藏或歌单，仍要覆盖云端备份？' : '覆盖云端备份',
      lines: [
        `将用本机当前的 ${favorites.length} 首收藏、${playlists.length} 个歌单、${prefCount} 项偏好设置，覆盖云端已有的整份备份。`,
        '云端只保留一份备份，被替换的旧备份无法恢复；本机数据不受影响。',
        ...(emptyLocal ? ['本机收藏与歌单为空：继续会把云端备份里的收藏与歌单清空。'] : []),
      ],
      confirmText: emptyLocal ? '仍然覆盖云端备份' : '覆盖云端备份',
      cancelText: '取消',
      danger: emptyLocal,
    })
    if (!sure) return
    begin('backup')
    try {
      const res = await bridge.pushBlob({ favorites, playlists, prefs })
      // 说明「覆盖」而不是「追加」：云端只保留一份备份，传新的就把旧的顶掉。
      // 之前的文案写「已备份」，容易让人以为旧备份还在。
      if (res.ok) {
        // 顺手刷一次资料行：后台用户表里的「收藏 / 歌单数」读的是 guaq_profiles，
        // 不是刚写的 guaq_blobs。实例此刻已经唤醒，这一下是热请求，几乎不额外花钱。
        void bridge.pushProfile({
          favoritesCount: favorites.length,
          playlistsCount: playlists.length,
        })
        setNotice(
          `已覆盖云端备份：${favorites.length} 首收藏、${playlists.length} 个歌单、${prefCount} 项偏好设置`,
        )
      } else setError(res.error ?? '备份失败')
    } finally {
      end()
    }
  }

  /**
   * 立即同步「今天」。
   *
   * 以前这里是 `await sync.pushNow(true)` 然后无条件写「已立即同步」——
   * pushNow 返回 void，断网/未登录也照样显示成功，用户以为数据上去了，后台却是空的。
   * 现在按返回值分三种收尾：跳过（本来就在云端）、成功、失败带原因。
   */
  const doSync = async () => {
    setError('')
    setNotice('')
    begin('sync')
    try {
      const r = await sync.pushNow(true)
      if (!r.ok) {
        setError(r.error ?? '同步失败')
        return
      }
      setNotice(
        r.skipped
          ? '今日数据已是最新，无需重复上传'
          : r.days && r.days > 1
            ? `已同步当前窗口内 ${r.days} 天的收听时长，后台已更新`
            : '已立即同步今日时长，后台已更新',
      )
    } finally {
      end()
    }
  }

  /** 手动回填：把本机最近 180 天的历史补到云端（自动上报只带窗口内的几天，历史得靠它） */
  const doBackfill = async () => {
    setError('')
    setNotice('')
    begin('backfill')
    try {
      const r = await sync.backfillNow()
      if (!r.ok) setError(r.error ?? '回填失败')
      else if (!r.uploaded) setNotice('本机没有可上传的历史记录')
      else setNotice(`已上传 ${r.uploaded} 天的历史记录（覆盖写，重复上传不会翻倍）`)
    } finally {
      end()
    }
  }

  /**
   * 退出登录。风险低（本地数据全在），但后果是「要重新输密码」，
   * 所以仍然要问一句 —— 免得点错之后还要去回忆密码。
   *
   * **退出前先同步一次**：自动上报最快也是 7 天一次，而退出之后就不再有登录态，
   * 这段时间听的歌要等到下次登录才可能上传（甚至换人用这台机器就再也不传了）。
   * 退出是最后一个「确定的」上传时机，必须顺手把数据推上去。
   * 但同步失败不硬拦人 —— 把后果说清楚，让用户自己决定要不要走。
   */
  const doSignOut = async () => {
    const sure = await confirm({
      title: '退出登录',
      lines: [
        '会先把这段时间的听歌时长同步到云端，然后回到登录界面。',
        '退出后需要重新输入用户名和密码；本机的听歌记录、收藏与歌单都会保留。',
      ],
      confirmText: '同步后退出',
      cancelText: '取消',
    })
    if (!sure) return
    setError('')
    setNotice('')

    begin('signout')
    const r = await sync.syncNow(true)
    end()

    if (!r.ok) {
      const go = await confirm({
        title: '云端同步失败',
        lines: [
          `原因：${r.error ?? '未知错误'}`,
          '仍然退出的话，这段时间的听歌时长要等下次登录才会补传 —— 本机记录不会丢。',
        ],
        confirmText: '仍然退出',
        cancelText: '留下重试',
      })
      if (!go) return
    }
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
    begin('purge')
    try {
      const res = await bridge.purge()
      if (!res.ok) {
        setError(res.error ?? '删除失败')
        return
      }
      setNotice('云端数据已删除')
      await account.signOut()
    } finally {
      end()
    }
  }

  /**
   * 从云端恢复收藏与歌单。
   *
   * 听歌统计的日级汇总不在这里恢复：登录完成后 `useCloudSync` 会自动拉取
   * `guaq_daily` 并按天取最大值合并进本地（见 `mergeCloudDaily`）；云端只有日级
   * 聚合、没有曲目明细，所以合并只补日汇总与时段桶，不伪造单曲记录。
   * 这个按钮仍只负责整包备份里的收藏/歌单/偏好。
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
    begin('restore')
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
      end()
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
                {spin('nickname') ?? null}
                {busyKey === 'nickname' ? '保存中…' : '保存'}
              </button>
            </div>

            <div className="account-actions">
              <button
                type="button"
                className="account-btn"
                disabled={busy}
                onClick={() => void doSync()}
              >
                {spin('sync') ?? <RefreshCw size={14} strokeWidth={2} />}
                {busyKey === 'sync' ? '正在同步…' : '立即同步时长'}
              </button>
              <button
                type="button"
                className="account-btn"
                disabled={busy}
                onClick={() => void doBackup()}
              >
                {spin('backup') ?? <Cloud size={14} strokeWidth={2} />}
                {busyKey === 'backup' ? '正在备份…' : '备份收藏与歌单'}
              </button>
              <button
                type="button"
                className="account-btn"
                disabled={busy}
                onClick={() => void doRestore()}
              >
                {spin('restore') ?? <Download size={14} strokeWidth={2} />}
                {busyKey === 'restore' ? '正在恢复…' : '从云端恢复'}
              </button>
              <button
                type="button"
                className="account-btn"
                disabled={busy}
                onClick={() => void doBackfill()}
              >
                {spin('backfill') ?? <Upload size={14} strokeWidth={2} />}
                {busyKey === 'backfill' ? '正在上传…' : '上传本机历史'}
              </button>
              <button
                type="button"
                className="account-btn ghost"
                disabled={busy}
                onClick={() => void doSignOut()}
              >
                {spin('signout') ?? <LogOut size={14} strokeWidth={2} />}
                {busyKey === 'signout' ? '同步后退出…' : '退出登录'}
              </button>
              <button
                type="button"
                className="account-btn danger"
                disabled={busy}
                onClick={() => void doPurge()}
              >
                {spin('purge') ?? <Trash2 size={14} strokeWidth={2} />}
                {busyKey === 'purge' ? '正在删除…' : '注销并删除云端数据'}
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
          听歌时长在应用启动时同步，最快每 7
          天一次（避免频繁唤醒云端服务）；本机记录始终是最完整的，
          想立刻推上去可以点「立即同步时长」。 「从云端恢复」只补齐本机缺少的收藏、歌单与偏好设置，
          <b>不会覆盖或删除</b>你现有的内容。 「备份」会用当前内容替换云端那份旧备份。
          听歌统计不跨设备合并：每台设备的统计只代表本机实际播放。
        </p>
      )}

      {dialog}
    </section>
  )
}
