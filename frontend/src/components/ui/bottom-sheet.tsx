import type { ReactNode } from "react"
import * as DialogPrimitive from "@radix-ui/react-dialog"
import { X } from "lucide-react"
import { cn } from "@/lib/utils"

interface BottomSheetProps {
  open: boolean
  onClose: () => void
  title?: string
  subtitle?: string
  grouped?: boolean
  children: ReactNode
  className?: string
}

/**
 * 原生 Apple iOS 26 风格圆角底部抽屉（基于 Radix Dialog：完整焦点陷阱、焦点还原、滚锁与无障碍语义）
 */
export function BottomSheet({
  open,
  onClose,
  title,
  subtitle,
  grouped = false,
  children,
  className,
}: BottomSheetProps) {
  return (
    <DialogPrimitive.Root open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay
          className="fixed inset-0 z-[90] bg-black/30 backdrop-blur-[2px] data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=open]:fade-in-0 data-[state=closed]:fade-out-0 duration-150 motion-reduce:animate-none"
        />
        <DialogPrimitive.Content
          className={cn(
            "fixed inset-x-0 bottom-0 z-[90] flex max-h-[88dvh] w-full flex-col overflow-hidden rounded-t-sheet border-t border-line-strong shadow-lg outline-none",
            "pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-3",
            "data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=open]:slide-in-from-bottom-6 data-[state=closed]:slide-out-to-bottom-6 duration-200 motion-reduce:animate-none",
            grouped ? "bg-ios-grouped" : "bg-surface",
            className,
          )}
        >
          <div className="mx-auto mb-3 h-1 w-10 shrink-0 rounded-full bg-line-strong" aria-hidden="true" />
          <div className="flex shrink-0 items-center justify-between px-5 pb-3">
            <div className="min-w-0">
              <DialogPrimitive.Title className="truncate text-[16px] font-semibold text-ink">
                {title || "面板"}
              </DialogPrimitive.Title>
              {subtitle ? (
                <DialogPrimitive.Description className="mt-0.5 truncate text-[12px] text-ink-disabled">
                  {subtitle}
                </DialogPrimitive.Description>
              ) : (
                <DialogPrimitive.Description className="sr-only">
                  {title || "面板详情"}
                </DialogPrimitive.Description>
              )}
            </div>
            <DialogPrimitive.Close
              aria-label="关闭"
              className="ml-3 flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-hover-soft text-ink-soft transition-colors active:scale-95"
            >
              <X className="h-4 w-4" strokeWidth={2} />
            </DialogPrimitive.Close>
          </div>
          <div className="ios-scroll min-h-0 flex-1 overflow-y-auto px-5">{children}</div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}
