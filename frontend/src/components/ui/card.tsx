import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "@/lib/utils"

/**
 * 竹渐卡片 · 1:1 外部端（zhishi-web）规范（24px 大圆角 rounded-2xl + 弱暖描边）
 * - default   白底 + 弱描边（与外部端 card.tsx 一致）
 * - soft      嵌套浅雾青底 + 弱描边
 * - elevated  重点抬升白底 + 明显悬浮阴影
 * - flat      白底 + 弱描边
 */
const cardVariants = cva(
  "rounded-2xl flex flex-col text-ink-primary transition-fine",
  {
    variants: {
      variant: {
        default: "bg-surface border border-line-soft",
        soft: "bg-surface-soft border border-line-soft",
        elevated: "bg-surface border border-line-soft shadow-md",
        flat: "bg-surface border border-line-soft",
      },
      padding: {
        none: "",
        sm: "p-4",
        md: "p-5",
        lg: "p-6",
        xl: "p-8",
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
