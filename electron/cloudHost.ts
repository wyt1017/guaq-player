// 云能力 IPC 宿主。
// 与 musicHost / audioResolve 同一模式：渲染层不碰网络细节，只按白名单调用。
//
// 参数一律在主进程侧做窄化（String()、字段挑选），不把渲染层传来的对象原样透传 ——
// 前端可以传任何东西，主进程必须假设它是坏的。
import { ipcMain } from 'electron'
import { sendCode, sessionInfo, signIn, signOut, signUp, verifyCode } from './cloudAuth'
import {
  backfillDaily,
  pullAll,
  purgeAccountData,
  pushBlob,
  pushDaily,
  pushProfile,
} from './cloudSync'
import type { DailyRow, ProfilePatch, UserBlob } from './cloudSync'

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : ''
}

export function registerCloudIpc(): void {
  // ── 会话 ──
  ipcMain.handle('cloud:session', () => sessionInfo())
  ipcMain.handle('cloud:sign-out', () => signOut())

  // ── 注册流程（发码 → 验码 → 注册）──
  ipcMain.handle('cloud:send-code', (_e, email: unknown) => sendCode(str(email)))
  ipcMain.handle('cloud:verify-code', (_e, id: unknown, code: unknown) =>
    verifyCode(str(id), str(code)),
  )

  ipcMain.handle(
    'cloud:sign-up',
    (
      _e,
      args: {
        email?: unknown
        verificationToken?: unknown
        username?: unknown
        password?: unknown
      },
    ) =>
      signUp({
        email: str(args?.email),
        verificationToken: str(args?.verificationToken),
        username: str(args?.username),
        password: typeof args?.password === 'string' ? args.password : '',
      }),
  )

  ipcMain.handle('cloud:sign-in', (_e, args: { username?: unknown; password?: unknown }) =>
    signIn({
      username: str(args?.username),
      password: typeof args?.password === 'string' ? args.password : '',
    }),
  )

  // ── 数据同步 ──
  ipcMain.handle('cloud:push-daily', (_e, row: Partial<DailyRow>) =>
    pushDaily({
      day: str(row?.day),
      seconds: Number(row?.seconds) || 0,
      plays: Number(row?.plays) || 0,
      songs: Number(row?.songs) || 0,
      hours: Array.isArray(row?.hours) ? (row.hours as number[]) : [],
      // 榜单只做形状校验，具体裁剪（去空名、限 10 条、非负取整）在 pushDaily 内完成
      topSongs: Array.isArray(row?.topSongs) ? row.topSongs : [],
    }),
  )

  ipcMain.handle('cloud:push-blob', (_e, blob: UserBlob) =>
    pushBlob({
      favorites: blob?.favorites,
      playlists: blob?.playlists,
      prefs: blob?.prefs,
    }),
  )

  ipcMain.handle('cloud:push-profile', (_e, patch: Partial<ProfilePatch>) =>
    pushProfile({
      nickname: typeof patch?.nickname === 'string' ? patch.nickname : undefined,
      favoritesCount: typeof patch?.favoritesCount === 'number' ? patch.favoritesCount : undefined,
      playlistsCount: typeof patch?.playlistsCount === 'number' ? patch.playlistsCount : undefined,
    }),
  )

  ipcMain.handle('cloud:pull', () => pullAll())

  // 历史回填：批量上传本地已有的每一天（渲染层负责从存档里取行）
  ipcMain.handle('cloud:backfill', (_e, rows: Partial<DailyRow>[]) =>
    backfillDaily(Array.isArray(rows) ? (rows as DailyRow[]) : []),
  )

  // 注销：删除该用户在云端的所有业务数据（不动认证账号本身，平台无此接口）
  ipcMain.handle('cloud:purge', () => purgeAccountData())
}
