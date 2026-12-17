import type { LucideIcon } from "lucide-react"
import { cn } from "@/lib/utils"

interface SegmentedTabsProps {
  tabs: { label: string; value: string; icon?: LucideIcon; disabled?: boolean }[]
  value: string
  onChange: (v: string) => void
  className?: string
  size?: "sm" | "md"
}

/** 分段切换（对齐 zhishi-web 胶囊轨道 + 纯白悬浮激活胶囊） */
export function SegmentedTabs({ tabs, value, onChange, className, size = "md" }: SegmentedTabsProps) {
  return (
    <div
      className={cn(
        "inline-flex self-start w-fit max-w-full overflow-x-auto items-center gap-0.5 p-1 rounded-full bg-paper-2 border border-line-light select-none",
        className
      )}
      role="tablist"
    >
      {tabs.map((tab) => {
        const active = tab.value === value
        const Icon = tab.icon
        return (
          <button
            key={tab.value}
            type="button"
            role="tab"
            aria-selected={active}
            disabled={tab.disabled}
            onClick={() => onChange(tab.value)}
            className={cn(
              "inline-flex items-center justify-center gap-1.5 whitespace-nowrap disabled:opacity-50 disabled:cursor-not-allowed shrink-0 rounded-full font-medium transition-fine focus-ring active:scale-[0.98]",
              size === "sm" ? "h-7 px-3 text-small" : "h-8 px-3.5 text-caption",
              active
                ? "bg-surface text-primary shadow-sm"
                : "text-ink-soft can-hover:hover:text-ink"
            )}
          >
            {Icon && <Icon className="w-3.5 h-3.5" strokeWidth={2} />}
            {tab.label}
          </button>
        )
      })}
    </div>
  )
}
