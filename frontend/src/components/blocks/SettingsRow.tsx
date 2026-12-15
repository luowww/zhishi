import type { ReactNode } from "react"
import type { LucideIcon } from "lucide-react"

export function SettingsRow({
  icon: Icon,
  title,
  desc,
  control,
  onClick,
}: {
  icon?: LucideIcon
  title: string
  desc?: ReactNode
  control?: ReactNode
  onClick?: () => void
}) {
  const content = (
    <>
      {Icon ? <Icon className="w-[18px] h-[18px] text-ink-disabled shrink-0" strokeWidth={1.9} /> : null}
      <div className="flex-1 min-w-0">
        <div className="text-[14px] text-ink font-medium">{title}</div>
        {desc && <div className="text-caption text-ink-soft break-words mt-0.5 tabular-nums">{desc}</div>}
      </div>
      {control && <div className="shrink-0">{control}</div>}
    </>
  )
  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        className="w-full flex min-h-11 items-center gap-3 py-3.5 text-left transition-fine rounded-sm px-2.5 focus-ring can-hover:hover:bg-hover-soft"
      >
        {content}
      </button>
    )
  }
  return <div className="flex min-h-11 items-center gap-3 py-3.5">{content}</div>
}
