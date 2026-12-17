import type { LucideIcon } from "lucide-react"
import { ChevronRight } from "lucide-react"
import { cn } from "@/lib/utils"

/** 快捷操作卡片 · 现代 12px 悬浮卡片 */
interface QuickActionCardProps {
  icon: LucideIcon
  title: string
  description: string
  onClick?: () => void
  className?: string
}

export function QuickActionCard({ icon: Icon, title, description, onClick, className }: QuickActionCardProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "group relative text-left overflow-hidden card-paper-interactive p-4",
        className,
      )}
    >
      <div className="flex items-center justify-between mb-3">
        <div className="w-9 h-9 rounded-sm bg-sea-subtle text-sea flex items-center justify-center can-hover:group-hover:bg-sea can-hover:group-hover:text-primary-foreground transition-colors duration-150">
          <Icon className="w-[18px] h-[18px]" strokeWidth={2} />
        </div>
        <ChevronRight className="w-4 h-4 text-ink-disabled can-hover:group-hover:text-ink can-hover:group-hover:translate-x-0.5 transition-[color,transform] duration-[140ms] ease-out-snappy" strokeWidth={2} />
      </div>
      <div className="text-[15px] font-semibold text-ink mb-0.5">{title}</div>
      <div className="text-caption text-ink-soft leading-relaxed truncate-2">{description}</div>
    </button>
  )
}
