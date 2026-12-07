import * as React from "react"
import type { LucideIcon } from "lucide-react"
import { cn } from "@/lib/utils"

/**
 * 竹渐统计卡片 · 24px 纯白/深炭悬浮卡 + 等宽数字
 */
interface StatCardProps {
  icon: LucideIcon
  label: string
  value: React.ReactNode
  hint?: string
  trend?: "up" | "down" | "flat"
  className?: string
  tone?: "primary" | "success" | "warning" | "info" | "neutral"
}

const toneMap = {
  primary: "bg-sea-subtle text-sea",
  success: "bg-success-soft text-success",
  warning: "bg-warning-soft text-warning",
  info: "bg-info-soft text-info",
  neutral: "bg-paper-2 text-ink-soft",
}

export function StatCard({ icon: Icon, label, value, hint, className, tone = "neutral" }: StatCardProps) {
  return (
    <div className={cn("bg-surface border border-line-light rounded-2xl p-4 md:p-5 flex items-start gap-3.5 shadow-card", className)}>
      <div className={cn("w-9 h-9 rounded-full flex items-center justify-center shrink-0", toneMap[tone])}>
        <Icon className="w-[18px] h-[18px]" strokeWidth={2} />
      </div>
      <div className="min-w-0 flex-1">
        <div className="text-small text-ink-secondary mb-1">{label}</div>
        <div className="text-[20px] font-semibold text-ink-primary leading-tight tracking-tight tabular-nums truncate-1">
          {value}
        </div>
        {hint && <div className="text-small text-ink-tertiary mt-1 tabular-nums truncate-1">{hint}</div>}
      </div>
    </div>
  )
}
