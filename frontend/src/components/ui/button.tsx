import * as React from "react"
import { Slot } from "@radix-ui/react-slot"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "@/lib/utils"

/**
 * 竹渐按钮 · 现代简约客户端规范（8px 圆角 + 双模高对比）
 * - primary   浅色深炭黑 / 深色高对比纯白，克制利落
 * - secondary / outline 纯白/深炭表面 + 发丝边框 + 轻阴影
 * - ghost     透明底，悬停浅灰面
 * - danger    警示红底白字
 */
const buttonVariants = cva(
  "inline-flex items-center justify-center gap-2 whitespace-nowrap font-medium select-none rounded-sm transition-all duration-150 ease-ease-out-expo disabled:pointer-events-none disabled:opacity-45 [&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-[17px] shrink-0 [&_svg]:shrink-0 outline-none focus-visible:ring-2 focus-visible:ring-sea-bright/30 active:scale-[0.98]",
  {
    variants: {
      variant: {
        primary: "bg-action text-action-foreground shadow-xs can-hover:hover:bg-action-hover",
        secondary:
          "bg-surface text-ink border border-line shadow-xs can-hover:hover:border-line-strong can-hover:hover:bg-paper-2",
        outline:
          "bg-surface text-ink border border-line shadow-xs can-hover:hover:border-line-strong can-hover:hover:bg-paper-2",
        ghost:
          "text-ink-soft can-hover:hover:bg-paper-2 can-hover:hover:text-ink",
        danger: "bg-danger text-white shadow-xs can-hover:hover:bg-danger/90",
      },
      size: {
        sm: "h-8 px-3 text-caption gap-1.5",
        md: "h-9 px-4 text-[14px]",
        default: "h-9 px-4 text-[14px]",
        lg: "h-11 px-5 text-body",
        xl: "h-12 px-6 text-body",
        icon: "h-9 w-9",
        "icon-sm": "h-8 w-8",
      },
    },
    defaultVariants: { variant: "primary", size: "md" },
  }
)

function Button({
  className,
  variant,
  size,
  asChild = false,
  ...props
}: React.ComponentProps<"button"> & VariantProps<typeof buttonVariants> & { asChild?: boolean }) {
  const Comp = asChild ? Slot : "button"
  return (
    <Comp
      data-slot="button"
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  )
}

export { Button, buttonVariants }
