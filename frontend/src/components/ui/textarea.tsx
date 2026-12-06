import * as React from "react"
import { cn } from "@/lib/utils"

function Textarea({ className, ...props }: React.ComponentProps<"textarea">) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        "flex min-h-20 w-full rounded-sm border border-line bg-surface px-3.5 py-2.5 text-[16px] lg:text-body text-ink-primary placeholder:text-ink-tertiary shadow-xs",
        "transition-[border-color,box-shadow,background-color] duration-150 outline-none",
        "focus-visible:border-sea-bright/60 focus-visible:ring-2 focus-visible:ring-sea-bright/15",
        "aria-invalid:border-danger aria-invalid:ring-2 aria-invalid:ring-danger/20",
        "disabled:cursor-not-allowed disabled:opacity-50",
        className
      )}
      {...props}
    />
  )
}

export { Textarea }
