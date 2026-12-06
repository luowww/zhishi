import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "@/lib/utils"

/**
 * 竹渐卡片 · 4 级纯净表面阶梯（12px 圆角 + 1px 发丝边 + TweakCN 轻弥散阴影）
 * - default   L1 主卡片（浅色纯白 / 深色深炭微边）
 * - soft      L2 内嵌次级块（浅雾灰 / 深炭灰）
 * - elevated  重点抬升卡（中阴影 + 品牌微边）
 * - flat      无阴影纯发丝描边卡
 */
const cardVariants = cva(
  "rounded-lg flex flex-col text-ink-primary transition-[border-color,box-shadow,background-color] duration-180 ease-ease-out-expo",
  {
    variants: {
      variant: {
        default: "bg-surface border border-line-light shadow-card",
        soft: "bg-surface-soft border border-line-light/80",
        elevated: "bg-surface border border-sea/25 shadow-md",
        flat: "bg-surface border border-line-light",
      },
    },
    defaultVariants: { variant: "default" },
  }
)

function Card({
  className,
  variant,
  ...props
}: React.ComponentProps<"div"> & VariantProps<typeof cardVariants>) {
  return (
    <div
      data-slot="card"
      className={cn(cardVariants({ variant }), className)}
      {...props}
    />
  )
}

function CardHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="card-header"
      className={cn("px-5 pt-5 pb-2 flex flex-col gap-1.5", className)}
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
  return <div data-slot="card-content" className={cn("px-5 pb-5", className)} {...props} />
}

function CardFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="card-footer"
      className={cn("px-5 pb-5 pt-2 flex items-center", className)}
      {...props}
    />
  )
}

function CardAction({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="card-action"
      className={cn("px-5 pt-5 self-end", className)}
      {...props}
    />
  )
}

export { Card, CardHeader, CardTitle, CardDescription, CardContent, CardFooter, CardAction, cardVariants }
