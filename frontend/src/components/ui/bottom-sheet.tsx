import { useLayoutEffect, useRef, type PointerEvent, type ReactNode } from "react"
import * as DialogPrimitive from "@radix-ui/react-dialog"
import { X } from "lucide-react"
import { cn } from "@/lib/utils"

interface BottomSheetProps {
  open: boolean
  onClose: () => void
  title?: string
  subtitle?: string
  description?: string
  restoreFocus?: () => void
  grouped?: boolean
  children: ReactNode
  className?: string
}

type SheetDrag = {
  pointerId: number
  startY: number
  lastY: number
  lastTime: number
  velocity: number
  startOffset: number
}

/**
 * 原生 Apple iOS 26 风格圆角底部抽屉（基于 Radix Dialog：完整焦点陷阱、焦点还原、滚锁与无障碍语义）
 */
export function BottomSheet({
  open,
  onClose,
  title,
  subtitle,
  description,
  restoreFocus,
  grouped = false,
  children,
  className,
}: BottomSheetProps) {
  const contentRef = useRef<HTMLDivElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const dragRef = useRef<SheetDrag | null>(null)

  useLayoutEffect(() => {
    const activeElement = document.activeElement
    if (open && activeElement instanceof HTMLElement && !contentRef.current?.contains(activeElement)) {
      previousFocusRef.current = activeElement
    }
    dragRef.current = null
    const content = contentRef.current
    if (!content) return
    delete content.dataset.dragging
    if (open) {
      content.style.removeProperty("--sheet-drag-offset")
    }
  }, [open])

  const startDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (!open || !event.isPrimary || event.button !== 0 || (event.target as HTMLElement).closest("button")) return
    dragRef.current = {
      pointerId: event.pointerId,
      startY: event.clientY,
      lastY: event.clientY,
      lastTime: event.timeStamp,
      velocity: 0,
      startOffset: 0,
    }
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  const moveDrag = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    const content = contentRef.current
    if (!drag || drag.pointerId !== event.pointerId || !content) return

    const distance = event.clientY - drag.startY
    if (!content.hasAttribute("data-dragging")) {
      if (Math.abs(distance) < 4) return
      const transform = getComputedStyle(content).transform
      drag.startOffset = transform === "none" ? 0 : new DOMMatrixReadOnly(transform).m42
      content.dataset.dragging = ""
    }
    const travel = drag.startOffset + distance
    const offset = travel >= 0 ? travel : Math.max(-24, travel * 0.2)
    content.style.setProperty("--sheet-drag-offset", `${offset}px`)

    drag.velocity = (event.clientY - drag.lastY) / Math.max(1, event.timeStamp - drag.lastTime)
    drag.lastY = event.clientY
    drag.lastTime = event.timeStamp
  }

  const finishDrag = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    const content = contentRef.current
    if (!drag || drag.pointerId !== event.pointerId || !content) return
    dragRef.current = null
    if (!content.hasAttribute("data-dragging")) return

    delete content.dataset.dragging
    const distance = event.clientY - drag.startY
    const elapsed = event.timeStamp - drag.lastTime
    const velocity = event.clientY === drag.lastY && elapsed <= 80
      ? drag.velocity
      : (event.clientY - drag.lastY) / Math.max(1, elapsed)
    if (event.type === "pointerup" && (distance >= 96 || (distance >= 4 && velocity > 0.11))) {
      onClose()
      return
    }
    content.style.setProperty("--sheet-drag-offset", "0px")
  }

  return (
    <DialogPrimitive.Root open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay
          className="fixed inset-0 z-[90] bottom-sheet-overlay bg-black/30 backdrop-blur-[2px]"
        />
        <DialogPrimitive.Content
          ref={contentRef}
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            if (restoreFocus) { restoreFocus(); return }
            const previousFocus = previousFocusRef.current
            if (previousFocus?.isConnected) previousFocus.focus()
          }}
          className={cn(
            "bottom-sheet fixed inset-x-0 bottom-0 z-[90] flex max-h-[88dvh] w-full flex-col overflow-hidden rounded-t-sheet shadow-float outline-none",
            "pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-3",
            grouped ? "bg-ios-grouped" : "bg-surface-elevated",
            className,
          )}
        >
          <div
            className="shrink-0 touch-none select-none"
            onPointerDown={startDrag}
            onPointerMove={moveDrag}
            onPointerUp={finishDrag}
            onPointerCancel={finishDrag}
            onLostPointerCapture={finishDrag}
          >
            <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-line-strong" aria-hidden="true" />
            <div className="flex items-center justify-between px-5 pb-3">
              <div className="min-w-0">
                <DialogPrimitive.Title className="truncate text-[16px] font-semibold text-ink">
                  {title || "面板"}
                </DialogPrimitive.Title>
                {subtitle ? (
                  <DialogPrimitive.Description className="mt-0.5 truncate text-[12px] text-ink-disabled">
                    {subtitle}
                  </DialogPrimitive.Description>
                ) : !description ? (
                  <DialogPrimitive.Description className="sr-only">
                    {title || "面板详情"}
                  </DialogPrimitive.Description>
                ) : null}
              </div>
              <DialogPrimitive.Close
                aria-label="关闭"
                className="ml-3 flex size-11 md:size-8 shrink-0 items-center justify-center rounded-full bg-hover-soft text-ink-soft transition-[color,background-color,transform] [transition-duration:var(--dur-micro)] ease-out-snappy active:scale-95 active:[transition-duration:var(--dur-press)] motion-reduce:active:scale-100"
              >
                <X className="h-4 w-4" strokeWidth={2} />
              </DialogPrimitive.Close>
            </div>
          </div>
          <div className="ios-scroll min-h-0 flex-1 overflow-y-auto px-5">
            {description && <DialogPrimitive.Description className="mb-4 text-[13.5px] leading-relaxed text-ink-soft">{description}</DialogPrimitive.Description>}
            {children}
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}
