import type { ReactNode, Ref } from "react"
import { useCallback, useEffect, useRef, useState } from "react"
import { ArrowLeftRight } from "lucide-react"
import { Button } from "@/components/ui/button"
import { useUI } from "@/context/UIContext"
import { cn } from "@/lib/utils"

export function AiRailSwapButton() {
  const { aiRailSide, toggleAiRailSide } = useUI()
  return (
    <Button
      type="button" variant="ghost" size="icon-sm" className="hidden md:inline-flex"
      aria-label="切换侧栏位置" title={aiRailSide === "left" ? "换到右侧" : "换到左侧"}
      onClick={toggleAiRailSide}
    >
      <ArrowLeftRight aria-hidden />
    </Button>
  )
}

export function AiRailHeader({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <header
      data-no-tip
      className={cn("flex h-11 shrink-0 select-none items-center gap-2 border-b border-line-light px-4", className)}
    >
      {children}
    </header>
  )
}

export function AiRailShell({
  children, open, railRef, label = "Tina 伴读", testId, drawer = false, onDismiss,
  width = 368, dragging = false, resizeHandle,
}: {
  children: ReactNode
  open: boolean
  railRef: Ref<HTMLElement>
  label?: string
  testId?: string
  drawer?: boolean
  onDismiss?: () => void
  width?: number
  dragging?: boolean
  resizeHandle?: ReactNode
}) {
  const { aiRailSide } = useUI()
  const left = aiRailSide === "left"
  const internalRailRef = useRef<HTMLElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const [overlayActive, setOverlayActive] = useState(false)
  const setRailRef = useCallback((node: HTMLElement | null) => {
    internalRailRef.current = node
    if (typeof railRef === "function") railRef(node)
    else if (railRef) railRef.current = node
  }, [railRef])

  useEffect(() => {
    if (!drawer) return
    const media = window.matchMedia("(max-width: 1023px)")
    const update = () => setOverlayActive(media.matches)
    update()
    media.addEventListener?.("change", update)
    return () => media.removeEventListener?.("change", update)
  }, [drawer])

  useEffect(() => {
    const rail = internalRailRef.current
    if (!rail || !drawer || !overlayActive) return
    if (open) {
      const active = document.activeElement
      if (active instanceof HTMLElement && !rail.contains(active)) previousFocusRef.current = active
      window.setTimeout(() => {
        const first = rail.querySelector<HTMLElement>("button, [href], input, textarea, select, [tabindex]:not([tabindex='-1'])")
        first?.focus()
      }, 0)
    } else {
      const previous = previousFocusRef.current
      if (previous?.isConnected) previous.focus()
    }
  }, [drawer, open, overlayActive])

  useEffect(() => {
    if (!drawer || !overlayActive || !open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault()
        onDismiss?.()
        return
      }
      if (event.key !== "Tab") return
      const rail = internalRailRef.current
      if (!rail) return
      const focusable = [...rail.querySelectorAll<HTMLElement>("button, [href], input, textarea, select, [tabindex]:not([tabindex='-1'])")]
        .filter((element) => !element.hasAttribute("disabled"))
      if (focusable.length === 0) return
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }
    document.addEventListener("keydown", onKeyDown)
    return () => document.removeEventListener("keydown", onKeyDown)
  }, [drawer, onDismiss, open, overlayActive])

  return (
    <>
      {drawer && open && <div className="fixed inset-0 z-[60] bg-black/20 lg:hidden" aria-hidden="true" onClick={onDismiss} />}
      <aside
        ref={setRailRef}
        aria-label={label}
        role={drawer ? "dialog" : undefined}
        aria-modal={drawer && overlayActive && open ? "true" : undefined}
        data-testid={testId}
        style={drawer ? undefined : { width: open ? width : 0, maxWidth: width }}
        className={cn(
          "h-full shrink-0 bg-surface",
          dragging ? "transition-none" : "transition-[width,border-color] ease-fluid",
          drawer
            ? "flex overflow-hidden max-lg:fixed max-lg:inset-y-0 max-lg:z-[70] max-lg:pt-[env(safe-area-inset-top)] max-lg:pb-[env(safe-area-inset-bottom)]"
            : "relative hidden md:flex",
          left ? "md:order-first max-lg:left-0" : "max-lg:right-0",
          open
            ? cn("border-line-light", drawer ? "[transition-duration:280ms]" : "[transition-duration:var(--dur-panel-open)]", left ? "border-r" : "border-l",
                drawer && "w-[380px] max-lg:w-[min(88vw,380px)] max-lg:shadow-float")
            : cn("pointer-events-none w-0 border-transparent", drawer ? "[transition-duration:200ms]" : "[transition-duration:var(--dur-panel-close)]"),
        )}
      >
        {open && resizeHandle}
        <div className="flex w-full overflow-hidden">
          <div style={drawer ? undefined : { width }} className={cn(
            "motion-rail-content flex h-full shrink-0 flex-col transition-[transform,opacity] ease-fluid",
            drawer && "w-[380px] max-lg:w-[min(88vw,380px)]",
            open ? cn("translate-x-0 opacity-100", drawer ? "[transition-duration:280ms]" : "[transition-duration:220ms]")
              : cn("opacity-0", drawer ? "[transition-duration:200ms]" : "[transition-duration:130ms]", left ? "-translate-x-[14px]" : "translate-x-[14px]"),
          )}>
            {children}
          </div>
        </div>
      </aside>
    </>
  )
}
