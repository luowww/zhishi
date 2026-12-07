import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "@/lib/utils"

/**
 * 竹渐状态标签 · 1:1 外部端（zhishi-web）胶囊徽章
 */
const badgeVariants = cva(
  "inline-flex items-center gap-1 rounded-full font-medium whitespace-nowrap tabular-nums",
  {
    variants: {
      variant: {
        neutral: "bg-surface-soft text-ink-soft border border-line-soft",
        primary: "bg-primary-soft text-primary border border-primary/20",
        success: "bg-success-soft text-success border border-success/20",
        warning: "bg-warning-soft text-warning border border-warning/20",
        danger: "bg-danger-soft text-danger border border-danger/20",
        info: "bg-info-soft text-info border border-info/20",
      },
      size: {
        sm: "h-5 px-2.5 text-micro leading-none",
        md: "h-6 px-3 text-small leading-none",
      },
    },
    defaultVariants: { variant: "neutral", size: "sm" },
  }
)

function Badge({
  className,
  variant,
  size,
  ...props
}: React.ComponentProps<"span"> & VariantProps<typeof badgeVariants>) {
  return <span data-slot="badge" className={cn(badgeVariants({ variant, size }), className)} {...props} />
}

export { Badge, badgeVariants }
