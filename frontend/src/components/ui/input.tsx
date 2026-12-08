import * as React from "react"
import { cn } from "@/lib/utils"

/** 竹渐输入框 · 1:1 外部端规范（12px 圆角 rounded-md + h-11） */
const Input = React.forwardRef<HTMLInputElement, React.ComponentProps<"input">>(
  ({ className, type = "text", ...props }, ref) => {
    return (
      <input
        ref={ref}
        type={type}
        data-slot="input"
        className={cn(
          "min-h-11 h-11 w-full rounded-md bg-surface border border-line px-3.5 text-[16px] lg:text-body text-ink-primary placeholder:text-ink-tertiary",
          "transition-fine",
          "focus:outline-none focus:border-sea-bright/60 focus:ring-2 focus:ring-sea-bright/15",
          "disabled:opacity-50 disabled:cursor-not-allowed",
          className
        )}
        {...props}
      />
    )
  }
)
Input.displayName = "Input"

export { Input }
