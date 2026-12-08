import * as React from "react"
import { cn } from "@/lib/utils"

/** 模块标题区 · 现代无衬线层次 */
interface SectionHeaderProps {
  title: string
  subtitle?: string
  children?: React.ReactNode
  className?: string
  onTitleClick?: () => void
  titleHint?: string
}

export function SectionHeader({
  title,
  subtitle,
  children,
  className,
  onTitleClick,
  titleHint,
}: SectionHeaderProps) {
  return (
    <div className={cn("flex items-center justify-between gap-4 mb-3.5", className)}>
      <div className="min-w-0">
        {onTitleClick ? (
          <button
            type="button"
            onClick={onTitleClick}
            className="group inline-flex items-baseline gap-2 text-left"
            title={titleHint || "点击切换"}
          >
            <h2 className="text-[15.5px] font-semibold text-ink leading-tight can-hover:group-hover:text-sea transition-colors">
              {title}
            </h2>
            {titleHint ? (
              <span className="text-small text-sea font-medium whitespace-nowrap">
                {titleHint}
              </span>
            ) : null}
          </button>
        ) : (
          <h2 className="text-[15.5px] font-semibold text-ink leading-tight">{title}</h2>
        )}
        {subtitle && <p className="text-small text-ink-disabled mt-0.5">{subtitle}</p>}
      </div>
      {children && <div className="flex items-center gap-2 shrink-0">{children}</div>}
    </div>
  )
}
