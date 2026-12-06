import * as React from "react"
import { Slot } from "@radix-ui/react-slot"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "@/lib/utils"

/**
 * 竹渐按钮 · 1:1 外部端（zhishi-web）全胶囊规范（rounded-full + 雾青黑字主按钮）
 * - primary   雾青主色实心胶囊（黑字 7.06:1 高对比）
 * - secondary 极浅雾青底，hover 转浅暖灰
 * - outline   纯白底 + 暖灰细描边
 * - ghost     透明底，hover 浅雾青底
 * - danger    警示红底白字
 */
const buttonVariants = cva(
  "inline-flex items-center justify-center gap-2 whitespace-nowrap font-semibold select-none rounded-full transition-fine disabled:pointer-events-none disabled:bg-paper-2 disabled:text-ink-disabled disabled:opacity-60 disabled:shadow-none [&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-[17px] shrink-0 [&_svg]:shrink-0 outline-none focus-visible:ring-2 focus-visible:ring-sea-bright/30 focus-visible:ring-offset-2 focus-visible:ring-offset-paper active:scale-[0.97] motion-reduce:active:scale-100",
  {
    variants: {
      variant: {
        primary: "bg-action text-action-foreground can-hover:hover:bg-action-hover",
        secondary:
          "bg-surface-soft text-ink can-hover:hover:bg-paper-2",
        outline:
          "bg-surface text-ink border border-line can-hover:hover:bg-surface-soft",
        ghost:
          "text-ink-soft can-hover:hover:bg-surface-soft can-hover:hover:text-ink",
        danger: "bg-danger text-white shadow-xs can-hover:hover:bg-danger/90 can-hover:hover:shadow-md",
      },
      size: {
        sm: "h-9 px-3.5 text-caption gap-1.5",
        md: "h-10 px-4 text-sm",
        default: "h-10 px-4 text-sm",
        lg: "h-11 px-5 text-body",
        xl: "h-[52px] px-6 text-body",
        icon: "h-10 w-10",
        "icon-sm": "h-9 w-9",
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
