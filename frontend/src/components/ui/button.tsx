import * as React from "react"
import { Slot } from "@radix-ui/react-slot"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "@/lib/utils"

/**
 * 竹渐按钮 · 方案 C 雾感学术冻结规范（02.05.03）
 * - primary   深化松雾青实心 + 纯白字
 * - soft      浅雾青柔底 + 松雾青文字（次级高亮按钮）
 * - secondary 浅暖灰底 + 暖炭墨文字
 * - outline   纯白底 + 暖灰极细描边
 * - ghost     透明底，hover 浅暖灰柔底
 * - danger    警示红底白字
 */
const buttonClasses = cva(
  "inline-flex items-center justify-center gap-2 whitespace-nowrap font-medium select-none min-h-[44px] md:min-h-0 transition-[transform,background-color,border-color,color,opacity] [transition-duration:var(--dur-micro)] ease-out-snappy disabled:pointer-events-none disabled:bg-paper-2 disabled:text-ink-disabled disabled:opacity-50 disabled:shadow-none [&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-[16px] shrink-0 [&_svg]:shrink-0 outline-none focus-visible:ring-2 focus-visible:ring-sea/35 focus-visible:ring-offset-2 focus-visible:ring-offset-surface active:scale-[0.97] active:[transition-duration:var(--dur-press)] motion-reduce:active:scale-100",
  {
    variants: {
      variant: {
        primary: "bg-action text-action-foreground can-hover:hover:bg-action-hover",
        soft: "bg-sea-subtle text-sea can-hover:hover:bg-sea/15",
        secondary:
          "bg-surface-subtle text-ink border border-line-light can-hover:hover:bg-hover-soft",
        outline:
          "bg-surface text-ink border border-line-strong can-hover:hover:bg-hover-soft",
        ghost:
          "text-ink-soft can-hover:hover:bg-hover-soft can-hover:hover:text-ink",
        danger: "bg-danger text-white can-hover:hover:bg-danger/90",
      },
      shape: { pill: "rounded-full", rect: "rounded-sm" },
      size: {
        sm: "h-8 px-3 text-[12.5px] gap-1.5",
        md: "h-9 px-4 text-[13.5px]",
        default: "h-9 px-4 text-[13.5px]",
        lg: "h-10 px-5 text-[14px]",
        xl: "h-11 px-6 text-[15px]",
        icon: "size-11 md:size-9",
        "icon-sm": "size-11 md:size-8",
      },
    },
    defaultVariants: { variant: "primary", size: "md" },
  }
)

function buttonVariants({ variant, size, shape, className }: VariantProps<typeof buttonClasses> & { className?: string } = {}) {
  const icon = size === "icon" || size === "icon-sm"
  const pill = !icon && (variant == null || variant === "primary" || variant === "danger")
  return cn(buttonClasses({ variant, size, shape: shape ?? (pill ? "pill" : "rect") }), className)
}

function Button({
  className,
  variant,
  size,
  shape,
  asChild = false,
  ...props
}: React.ComponentProps<"button"> & VariantProps<typeof buttonVariants> & { asChild?: boolean }) {
  const Comp = asChild ? Slot : "button"
  return (
    <Comp
      data-slot="button"
      className={cn(buttonVariants({ variant, size, shape, className }))}
      {...props}
    />
  )
}

export { Button, buttonVariants }
