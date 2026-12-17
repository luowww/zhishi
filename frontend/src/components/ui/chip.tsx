import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "@/lib/utils"

/**
 * 竹渐筛选 Chip · 保持利落胶囊与双模高对比
 */
const chipVariants = cva(
  "inline-flex items-center gap-1.5 rounded-full font-medium transition-[transform,background-color,border-color,color] duration-[140ms] ease-out-snappy cursor-pointer select-none whitespace-nowrap active:scale-[0.98] [&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-3.5",
  {
    variants: {
      variant: {
        default:
          "bg-surface text-ink-soft border border-line shadow-xs can-hover:hover:border-line-strong can-hover:hover:text-ink",
        selected: "bg-sea-subtle text-sea border border-sea/30",
        filter:
          "bg-surface text-ink-soft border border-line shadow-xs can-hover:hover:border-sea/40 can-hover:hover:text-sea",
      },
      size: {
        sm: "h-7 px-3 text-small",
        md: "h-8 px-3.5 text-caption",
      },
    },
    defaultVariants: { variant: "default", size: "md" },
  }
)

function Chip({
  className,
  variant,
  size,
  ...props
}: React.ComponentProps<"button"> & VariantProps<typeof chipVariants>) {
  return (
    <button
      type="button"
      data-slot="chip"
      className={cn(chipVariants({ variant, size, className }))}
      {...props}
    />
  )
}

export { Chip, chipVariants }
