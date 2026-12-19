import { forwardRef } from 'react'
import { Loader2, Search, X } from 'lucide-react'
import IconButton from './IconButton'

interface SearchBoxProps {
  value: string
  onChange: (v: string) => void
  onSubmit: () => void
  /** 清空输入（回到空闲态并丢弃在途请求由调用方处理） */
  onClear: () => void
  busy?: boolean
  placeholder?: string
  ariaLabel?: string
  className?: string
}

/**
 * 大搜索框：聚焦时强调色描边 + 外环，回车/按钮提交，清空按钮有值才出现。
 * 只负责输入框外观与事件转发，搜索请求与状态机仍留在 SearchPage。
 */
const SearchBox = forwardRef<HTMLInputElement, SearchBoxProps>(function SearchBox(
  {
    value,
    onChange,
    onSubmit,
    onClear,
    busy = false,
    placeholder = '搜索歌曲、歌手',
    ariaLabel = '搜索歌曲',
    className,
  },
  ref,
) {
  return (
    <form
      className={`ui-search-box${className ? ` ${className}` : ''}`}
      role="search"
      onSubmit={(e) => {
        e.preventDefault()
        onSubmit()
      }}
    >
      <Search size={18} strokeWidth={2} aria-hidden="true" />
      <input
        ref={ref}
        className="ui-search-input"
        value={value}
        autoComplete="off"
        spellCheck={false}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        aria-label={ariaLabel}
      />
      {busy && <Loader2 size={16} strokeWidth={2} className="ui-search-spin" aria-hidden="true" />}
      {value.length > 0 && (
        <IconButton
          label="清空搜索"
          title="清空"
          size="sm"
          className="ui-search-clear"
          onClick={onClear}
        >
          <X size={14} strokeWidth={2.2} />
        </IconButton>
      )}
      <button
        type="submit"
        className="ui-search-submit"
        disabled={!value.trim() || busy}
        aria-label="搜索"
      >
        搜索
      </button>
    </form>
  )
})

export default SearchBox
