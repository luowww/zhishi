import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "@/lib/utils"

/**
 * 竹渐状态标签 · 02.05.03 克制轻柔徽章（每卡片不超过 2~3 枚）
 */
const badgeVariants = cva(
  "inline-flex items-center gap-1 rounded-full font-medium whitespace-nowrap tabular-nums",
  {
    variants: {
      variant: {
        neutral: "bg-surface-subtle text-ink-soft",
        primary: "bg-sea-subtle text-sea",
        ember: "bg-ember-subtle text-ember",
        success: "bg-success-soft text-success",
        warning: "bg-warning-soft text-warning",
        danger: "bg-danger-soft text-danger",
        info: "bg-info-soft text-info",
      },
      size: {
        sm: "h-5 px-2 text-[11.5px] leading-none",
        md: "h-6 px-2.5 text-[12px] leading-none",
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
