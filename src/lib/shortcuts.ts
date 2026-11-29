// 全局快捷键的唯一真源（纯数据 + 纯函数，零 DOM、零 React）。
//
// 为什么要有这个文件：键位原来散在 `useGlobalShortcuts` 的 switch、
// `ShortcutsSection` 的手写表、`Sidebar` 的 Alt+↑/↓、App 的 Ctrl+, 和
// electron 的全局热键五处；设置页的说明已经和实现漂移过一次（表里写
// 「←→ 快进 10 秒」，实现里还额外为 P 开了按钮例外）。
//
// 设计口径（2026-11 改造）：
//   1. 所有功能动作至少两个键（修饰键 + 主键），单键只留 Esc（取消语义）；
//   2. 字母类统一 Ctrl+Alt+字母，避开输入法的 Ctrl+Shift 切换；
//   3. 方向类**不用 Ctrl+Alt+方向**：Intel 显卡驱动会全局截获这组热键
//      （旋转屏幕），Electron 收不到，所以快进/快退与音量走 Ctrl+Shift+方向，
//      上/下一曲走 Ctrl+Alt+PageUp/PageDown；
//   4. 匹配用 `KeyboardEvent.code`（物理键位），不受键盘布局/输入法影响。
import type { KeyboardEvent as ReactKeyboardEvent } from 'react'

export type ShortcutGroup = '播放控制' | '界面与浮窗' | '队列'

/** 组合键描述：code 用 KeyboardEvent.code，修饰键缺省为 false */
export interface KeyCombo {
  code: string
  ctrl?: true
  alt?: true
  shift?: true
}

export interface ShortcutDef {
  /** 与 hook / 设置页共用的稳定 id */
  id: string
  label: string
  group: ShortcutGroup
  keys: KeyCombo[]
  /**
   * global：窗口内全局生效（默认）
   * queue：只在队列行内生效（由 Sidebar 的 onKeyDown 调用 matchShortcut 判定）
   * dialog：由各浮层自行处理（Esc），不参与全局匹配
   */
  scope?: 'global' | 'queue' | 'dialog'
  /** 主进程注册的系统级热键：渲染层不要再匹配，否则会和主进程各触发一次 */
  systemGlobal?: boolean
  /** 展示在设置页的补充说明 */
  note?: string
}

export const SHORTCUTS: ShortcutDef[] = [
  {
    id: 'play',
    label: '播放 / 暂停',
    group: '播放控制',
    keys: [{ code: 'KeyP', ctrl: true, alt: true }],
  },
  {
    id: 'seekBack',
    label: '快退 10 秒',
    group: '播放控制',
    keys: [{ code: 'ArrowLeft', ctrl: true, shift: true }],
  },
  {
    id: 'seekForward',
    label: '快进 10 秒',
    group: '播放控制',
    keys: [{ code: 'ArrowRight', ctrl: true, shift: true }],
  },
  {
    id: 'prev',
    label: '上一曲',
    group: '播放控制',
    keys: [{ code: 'PageUp', ctrl: true, alt: true }],
  },
  {
    id: 'next',
    label: '下一曲',
    group: '播放控制',
    keys: [{ code: 'PageDown', ctrl: true, alt: true }],
  },
  {
    id: 'volumeUp',
    label: '音量 +5%',
    group: '播放控制',
    keys: [{ code: 'ArrowUp', ctrl: true, shift: true }],
  },
  {
    id: 'volumeDown',
    label: '音量 -5%',
    group: '播放控制',
    keys: [{ code: 'ArrowDown', ctrl: true, shift: true }],
  },
  {
    id: 'favorite',
    label: '收藏 / 取消收藏当前歌曲',
    group: '播放控制',
    keys: [{ code: 'KeyF', ctrl: true, alt: true }],
  },
  {
    id: 'mute',
    label: '静音 / 取消静音',
    group: '播放控制',
    keys: [{ code: 'KeyM', ctrl: true, alt: true }],
  },
  {
    id: 'particle',
    label: '进入 / 退出粒子空间',
    group: '界面与浮窗',
    keys: [{ code: 'KeyG', ctrl: true, alt: true }],
  },
  {
    id: 'settings',
    label: '打开 / 关闭设置',
    group: '界面与浮窗',
    keys: [{ code: 'Comma', ctrl: true }],
  },
  {
    id: 'lyric',
    label: '显示 / 隐藏桌面歌词',
    group: '界面与浮窗',
    keys: [{ code: 'KeyL', ctrl: true, shift: true }],
    systemGlobal: true,
    note: '由主进程注册，应用未聚焦时也生效',
  },
  {
    id: 'dismiss',
    label: '关闭菜单 / 弹窗',
    group: '界面与浮窗',
    keys: [{ code: 'Escape' }],
    scope: 'dialog',
    note: '唯一的单键例外（取消语义）',
  },
  {
    id: 'queueUp',
    label: '队列中上移当前行',
    group: '队列',
    keys: [{ code: 'ArrowUp', alt: true, shift: true }],
    scope: 'queue',
  },
  {
    id: 'queueDown',
    label: '队列中下移当前行',
    group: '队列',
    keys: [{ code: 'ArrowDown', alt: true, shift: true }],
    scope: 'queue',
  },
]

/** 展示用按键名：与键盘上的印字一致，避免设置页出现 KeyP 这种内部 code */
const CODE_LABEL: Record<string, string> = {
  KeyP: 'P',
  KeyF: 'F',
  KeyM: 'M',
  KeyG: 'G',
  KeyL: 'L',
  Comma: ',',
  ArrowLeft: '←',
  ArrowRight: '→',
  ArrowUp: '↑',
  ArrowDown: '↓',
  PageUp: 'PgUp',
  PageDown: 'PgDn',
  Escape: 'Esc',
  Space: 'Space',
}

export function formatKeys(def: ShortcutDef): string[] {
  return def.keys.map((k) => {
    const parts: string[] = []
    if (k.ctrl) parts.push('Ctrl')
    if (k.alt) parts.push('Alt')
    if (k.shift) parts.push('Shift')
    parts.push(CODE_LABEL[k.code] ?? k.code)
    return parts.join(' + ')
  })
}

type KeyEventLike = Pick<
  KeyboardEvent | ReactKeyboardEvent,
  'code' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey'
>

/**
 * 返回命中的快捷键 id；未命中返回 null。
 * `metaKey` 视为 Ctrl 的别名（Web 预览在 macOS 上也能用同一套键位）。
 */
export function matchShortcut(e: KeyEventLike, scope: 'global' | 'queue' = 'global'): string | null {
  const ctrl = e.ctrlKey || e.metaKey
  for (const def of SHORTCUTS) {
    if (def.systemGlobal) continue
    if ((def.scope ?? 'global') !== scope) continue
    for (const k of def.keys) {
      if (!!k.ctrl !== ctrl) continue
      if (!!k.alt !== e.altKey) continue
      if (!!k.shift !== e.shiftKey) continue
      if (k.code !== e.code) continue
      return def.id
    }
  }
  return null
}

/** 输入框/文本域/可编辑区域/滑杆聚焦时，全局快捷键让位（避免打字与微调误触） */
export function isEditableTarget(el: Element | null): boolean {
  if (!el) return false
  const tag = el.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  if ('isContentEditable' in el && (el as HTMLElement).isContentEditable) return true
  // 测试桩/非元素对象可能没有 getAttribute；真实事件目标一定有。
  if (typeof el.getAttribute === 'function' && el.getAttribute('role') === 'slider') return true
  return false
}
