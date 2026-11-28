import { Keyboard } from 'lucide-react'
import { SettingsCard } from './controls'

interface ShortcutItem {
  keys: string[]
  label: string
}

interface ShortcutGroup {
  title: string
  items: ShortcutItem[]
}

/**
 * 快捷键说明（只读）。
 *
 * 当前键位写死在 useGlobalShortcuts / Sidebar / electron 的全局热键里，
 * 本页只负责「让用户找得到」，不提供改键。新增快捷键时记得同步这张表。
 */
const GROUPS: ShortcutGroup[] = [
  {
    title: '播放控制',
    items: [
      { keys: ['空格'], label: '播放 / 暂停' },
      { keys: ['←', '→'], label: '快退 / 快进 10 秒' },
      { keys: ['Ctrl', '←/→'], label: '上一曲 / 下一曲' },
      { keys: ['↑', '↓'], label: '音量 +5% / -5%' },
      { keys: ['F'], label: '收藏 / 取消收藏当前歌曲' },
      { keys: ['M'], label: '静音 / 取消静音' },
    ],
  },
  {
    title: '界面与浮窗',
    items: [
      { keys: ['L'], label: '显示 / 隐藏桌面歌词' },
      { keys: ['Ctrl', 'Shift', 'L'], label: '全局显示 / 隐藏桌面歌词（应用未聚焦也生效）' },
      { keys: ['P'], label: '进入 / 退出粒子空间' },
      { keys: ['Ctrl', ','], label: '打开设置' },
      { keys: ['Esc'], label: '关闭菜单 / 弹窗' },
    ],
  },
  {
    title: '队列',
    items: [{ keys: ['Alt', '↑/↓'], label: '在播放队列中上移 / 下移当前行' }],
  },
]

export default function ShortcutsSection() {
  return (
    <SettingsCard
      title="快捷键"
      desc="当前版本键位固定，暂不支持自定义"
      icon={<Keyboard size={15} strokeWidth={2} />}
    >
      <div className="shortcut-groups">
        {GROUPS.map((group) => (
          <section className="shortcut-group" key={group.title}>
            <h3>{group.title}</h3>
            {group.items.map((item) => (
              <div className="shortcut-row" key={item.label}>
                <span>{item.label}</span>
                <span className="shortcut-keys">
                  {item.keys.map((k) => (
                    <kbd key={k}>{k}</kbd>
                  ))}
                </span>
              </div>
            ))}
          </section>
        ))}
      </div>
      <p className="settings-note">
        输入框、文本域与滑杆聚焦时，字母与方向键快捷键会自动让位，避免打字或调音量时误触。
      </p>
    </SettingsCard>
  )
}
