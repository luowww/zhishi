import type { ReactNode } from "react"
import { ChevronRight } from "lucide-react"
import { cn } from "@/lib/utils"

interface InsetGroupProps {
  title?: string
  rightHint?: string
  children: ReactNode
  className?: string
}

/**
 * Apple iOS 26 Grouped Inset 列表容器（rounded-[20px] 纯白内嵌卡 + 极细内部发丝分隔）
 */
export function InsetGroup({ title, rightHint, children, className }: InsetGroupProps) {
  return (
    <section className={cn("w-full", className)}>
      {(title || rightHint) && (
        <div className="flex items-center justify-between px-1 pb-2">
          {title ? <h2 className="text-[13px] font-semibold text-ink-soft">{title}</h2> : <span />}
          {rightHint && <span className="text-[11.5px] text-ink-disabled">{rightHint}</span>}
        </div>
      )}
      <div className="overflow-hidden rounded-[20px] border border-line-light bg-ios-card divide-y divide-line-light">
        {children}
      </div>
    </section>
  )
}

interface InsetRowProps {
  title: string
  subtitle?: string
  leading?: ReactNode
  trailing?: ReactNode
  showChevron?: boolean
  onClick?: () => void
  className?: string
}

export function InsetRow({
  title,
  subtitle,
  leading,
  trailing,
  showChevron = true,
  onClick,
  className,
}: InsetRowProps) {
  const Tag = onClick ? "button" : "div"
  return (
    <Tag
      type={onClick ? "button" : undefined}
      onClick={onClick}
      className={cn(
        "flex min-h-[54px] w-full items-center gap-3 px-4 py-3 text-left transition-colors",
        onClick && "cursor-pointer active:bg-hover-soft can-hover:hover:bg-hover-soft/70",
        className,
      )}
    >
      {leading && <div className="shrink-0">{leading}</div>}
      <div className="min-w-0 flex-1">
        <div className="truncate text-[14.5px] font-medium leading-snug text-ink">{title}</div>
        {subtitle && <div className="mt-0.5 truncate text-[12px] text-ink-disabled">{subtitle}</div>}
      </div>
      {trailing && <div className="shrink-0">{trailing}</div>}
      {showChevron && onClick && (
        <ChevronRight className="h-4 w-4 shrink-0 text-ink-soft opacity-40" strokeWidth={2} />
      )}
    </Tag>
  )
}
