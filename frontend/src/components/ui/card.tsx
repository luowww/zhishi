import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "@/lib/utils"

/**
 * 竹渐容器卡片 · 02.05.03 工艺铁律（层次只声明一次，严禁边框+重阴影叠加鬼影卡）
 * - default   纯白实底 + 极细 1px 发丝边，零阴影
 * - soft      暖柔底块（surface-subtle），用于公式块、内嵌提示与次级分区
 * - elevated  单层轻柔海拔阴影，用于居中输入框等焦点容器
 * - flat      纯白实底 + 发丝边
 */
const cardVariants = cva(
  "rounded-xl flex flex-col text-ink-primary transition-fine",
  {
    variants: {
      variant: {
        default: "bg-surface border border-line-light",
        soft: "bg-surface-subtle border border-line-light",
        elevated: "bg-surface border-0 shadow-md",
        flat: "bg-surface border border-line-light",
      },
      padding: {
        none: "",
        sm: "p-4",
        md: "p-5",
        lg: "p-6",
        xl: "p-7",
      },
    },
    defaultVariants: { variant: "default", padding: "none" },
  }
)

function Card({
  className,
  variant,
  padding,
  ...props
}: React.ComponentProps<"div"> & VariantProps<typeof cardVariants>) {
  return (
    <div
      data-slot="card"
      className={cn(cardVariants({ variant, padding }), className)}
      {...props}
    />
  )
}

function CardHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="card-header"
      className={cn("px-6 pt-6 pb-2 flex flex-col gap-1.5", className)}
      {...props}
    />
  )
}

function CardTitle({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="card-title"
      className={cn("text-card-title font-semibold text-ink-primary", className)}
      {...props}
    />
  )
}

function CardDescription({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="card-description"
      className={cn("text-caption text-ink-secondary", className)}
      {...props}
    />
  )
}

function CardContent({ className, ...props }: React.ComponentProps<"div">) {
  return <div data-slot="card-content" className={cn("px-6 pb-6", className)} {...props} />
}

function CardFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="card-footer"
      className={cn("px-6 pb-6 pt-2 flex items-center", className)}
      {...props}
    />
  )
}

function CardAction({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="card-action"
      className={cn("px-6 pt-6 self-end", className)}
      {...props}
    />
  )
}

export { Card, CardHeader, CardTitle, CardDescription, CardContent, CardFooter, CardAction, cardVariants }
