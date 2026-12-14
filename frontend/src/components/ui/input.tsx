import * as React from "react"
import { cn } from "@/lib/utils"

/** 竹渐输入框 · 02.05.03 规范（10px 圆角 + 语义焦点环 + 移动端 16px 防放大护栏） */
const Input = React.forwardRef<HTMLInputElement, React.ComponentProps<"input">>(
  ({ className, type = "text", ...props }, ref) => {
    return (
      <input
        ref={ref}
        type={type}
        data-slot="input"
        className={cn(
          "min-h-10 h-10 w-full rounded-md bg-surface border border-line-strong px-3.5 text-[16px] lg:text-[14px] text-ink-primary placeholder:text-ink-tertiary",
          "transition-fine",
          "focus:outline-none focus-visible:border-sea focus-visible:ring-2 focus-visible:ring-sea/20",
          "aria-[invalid=true]:border-danger aria-[invalid=true]:focus-visible:ring-danger/20",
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
