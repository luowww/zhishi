import type { ReactNode } from "react"
import { createPortal } from "react-dom"
import { X } from "lucide-react"
import { cn } from "@/lib/utils"

export function RailOverlay({
  open,
  title,
  onClose,
  children,
}: {
  open: boolean
  title: string
  onClose: () => void
  children: ReactNode
}) {
  return createPortal(
    <div
      className={cn(
        "fixed left-0 right-0 bottom-0 z-50 transition-[visibility] duration-200",
        open ? "visible" : "invisible pointer-events-none",
      )}
      style={{ top: "calc(4rem + env(safe-area-inset-top, 0px))" }}
      aria-hidden={!open}
    >
      <button
        type="button"
        className={cn(
          "absolute inset-0 bg-ink/25 transition-opacity duration-200",
          open ? "opacity-100" : "opacity-0",
        )}
        aria-label="关闭侧栏"
        onClick={onClose}
      />
      <aside
        className={cn(
          "absolute top-0 right-0 bottom-0 w-[20.5rem] max-w-[92vw] rounded-l-workspace bg-paper border-l border-line-light flex flex-col",
          "shadow-lg transition-transform duration-220 ease-ease-out-expo",
          open ? "translate-x-0" : "translate-x-full",
        )}
      >
        <div className="h-14 px-5 flex items-center justify-between border-b border-line-light shrink-0">
          <h2 className="text-card-title font-semibold text-ink">{title}</h2>
          <button
            type="button"
            onClick={onClose}
            className="w-9 h-9 rounded-full flex items-center justify-center text-ink-disabled can-hover:hover:bg-surface-soft can-hover:hover:text-ink transition-fine focus-ring"
            aria-label="关闭"
          >
            <X className="w-4 h-4" strokeWidth={2} />
          </button>
        </div>
        <div className="flex-1 overflow-y-auto scroll-thin p-4">{children}</div>
      </aside>
    </div>,
    document.body,
  )
}
