import * as React from "react"
import { cn } from "@/lib/utils"

/** 竹渐输入框 · 8px 圆角 + 纯净抬升面 + 清晰聚焦环 */
const Input = React.forwardRef<HTMLInputElement, React.ComponentProps<"input">>(
  ({ className, type = "text", ...props }, ref) => {
    return (
      <input
        ref={ref}
        type={type}
        data-slot="input"
        className={cn(
          "h-10 w-full rounded-sm bg-surface border border-line px-3.5 text-[16px] lg:text-body text-ink-primary placeholder:text-ink-tertiary shadow-xs",
          "transition-[border-color,box-shadow,background-color] duration-150",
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
