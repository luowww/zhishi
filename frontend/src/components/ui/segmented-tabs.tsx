import type { LucideIcon } from "lucide-react"
import { cn } from "@/lib/utils"

interface SegmentedTabsProps {
  tabs: { label: string; value: string; icon?: LucideIcon }[]
  value: string
  onChange: (v: string) => void
  className?: string
  size?: "sm" | "md"
}

/** 分段切换 · 10px 槽 + 8px 纯白/深炭滑块 */
export function SegmentedTabs({ tabs, value, onChange, className, size = "md" }: SegmentedTabsProps) {
  return (
    <div
      className={cn(
        "inline-flex items-center gap-1 p-1 rounded-md bg-paper-2 border border-line-light select-none",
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
            onClick={() => onChange(tab.value)}
            className={cn(
              "inline-flex items-center justify-center gap-1.5 rounded-sm font-medium transition-all duration-160 ease-ease-out-expo active:scale-[0.98]",
              size === "sm" ? "h-7 px-3 text-small" : "h-8 px-3.5 text-caption",
              active
                ? "bg-surface text-ink-primary shadow-xs border border-line-light/80"
                : "text-ink-secondary border border-transparent can-hover:hover:text-ink-primary"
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
