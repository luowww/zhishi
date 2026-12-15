import * as React from "react"
import { Search } from "lucide-react"
import { cn } from "@/lib/utils"

/** 搜索输入框，左侧带搜索图标 */
const SearchInput = React.forwardRef<
  HTMLInputElement,
  React.ComponentProps<"input"> & { icon?: React.ReactNode }
>(({ className, placeholder = "搜索...", icon, ...props }, ref) => {
  return (
    <div className="relative group w-full md:w-[260px]">
      <Search
        className="absolute left-3.5 top-1/2 -translate-y-1/2 size-[15px] text-ink-tertiary group-focus-within:text-primary transition-colors"
        strokeWidth={2}
      />
      <input
        ref={ref}
        type="search"
        placeholder={placeholder}
        data-slot="search-input"
        className={cn(
          "w-full min-h-[44px] md:min-h-0 md:h-9 pl-9 pr-4 rounded-full bg-surface border border-line text-[16px] md:text-[13.5px] text-ink-primary placeholder:text-ink-tertiary",
          "focus:outline-none focus:border-primary/50 focus:ring-2 focus:ring-primary/10 transition-[border-color,box-shadow,background-color] duration-[140ms] ease-[var(--ease-out-snappy)]",
          className
        )}
        {...props}
      />
      {icon && <div className="absolute right-3 top-1/2 -translate-y-1/2">{icon}</div>}
    </div>
  )
})
SearchInput.displayName = "SearchInput"

export { SearchInput }
