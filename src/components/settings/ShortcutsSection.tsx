import { useState } from 'react'
import { Keyboard, Sparkles } from 'lucide-react'
import { SHORTCUTS, formatKeys } from '../../lib/shortcuts'
import type { ShortcutGroup } from '../../lib/shortcuts'
import { SettingsCard } from './controls'
import Notice from '../ui/Notice'
import Button from '../ui/Button'

/**
 * 快捷键说明（只读）。
 *
 * 键位表不再手写在 JSX 里：唯一真源是 `src/lib/shortcuts.ts`，
 * 本页只按分组渲染（label + formatKeys），新增/改键只改那一个文件。
 * 曾经这里手写过一张表，和 `useGlobalShortcuts` 漂移过（表里写空格播放，
 * 实现里还额外给 P 开按钮例外），所以改成同源。
 */
const GROUP_ORDER: ShortcutGroup[] = ['播放控制', '界面与浮窗', '队列']

/** 一次性迁移提示的已读标记（localStorage；读写失败按已读处理，不阻塞页面） */
const MIGRATE_ACK_KEY = 'guaq-shortcuts-v2-ack'

function readMigrated() {
  try {
    return localStorage.getItem(MIGRATE_ACK_KEY) === '1'
  } catch {
    return true
  }
}

export default function ShortcutsSection() {
  const [migrated, setMigrated] = useState(readMigrated)

  const acknowledge = () => {
    try {
      localStorage.setItem(MIGRATE_ACK_KEY, '1')
    } catch {
      // 隐私模式/存储被禁用时忽略：本次会话内隐藏即可
    }
    setMigrated(true)
  }

  return (
    <SettingsCard
      title="快捷键"
      desc="全部为组合键，单键只保留 Esc（取消/关闭）；当前版本暂不支持自定义"
      icon={<Keyboard size={15} strokeWidth={2} />}
    >
      {!migrated && (
        <Notice
          tone="info"
          className="shortcut-migrate"
          icon={<Sparkles size={15} strokeWidth={2} />}
          action={
            <Button size="sm" variant="ghost" onClick={acknowledge}>
              知道了
            </Button>
          }
        >
          快捷键已统一为组合键：空格不再单独播放/暂停，播放改用 Ctrl+Alt+P，完整键位见下表。
        </Notice>
      )}
      <div className="shortcut-groups">
        {GROUP_ORDER.map((title) => {
          const items = SHORTCUTS.filter((s) => s.group === title)
          if (items.length === 0) return null
          return (
            <section className="shortcut-group" key={title}>
              <h3>{title}</h3>
              {items.map((item) => (
                <div className="shortcut-row" key={item.id}>
                  <span>
                    {item.label}
                    {item.note && <em className="shortcut-note">{item.note}</em>}
                  </span>
                  <span className="shortcut-keys">
                    {formatKeys(item).map((k) => (
                      <kbd key={k}>{k}</kbd>
                    ))}
                  </span>
                </div>
              ))}
            </section>
          )
        })}
      </div>
      <p className="settings-note">
        输入框、文本域与滑杆聚焦时，全局快捷键会自动让位，避免打字或调音量时误触。
      </p>
    </SettingsCard>
  )
}
