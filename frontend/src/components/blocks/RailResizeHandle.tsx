import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import type { KeyboardEvent, PointerEvent } from "react"
import { cn } from "@/lib/utils"

type RailSide = "left" | "right"

// Only one pointer may borrow the document's cursor and selection styles.
let activeDragOwner: HTMLElement | null = null

export function useResizableRailWidth({
  storageKey, defaultWidth = 368, minWidth = 300, maxWidth = 620, maxRatio = 0.55,
  reservedWidth = 0, minMainWidth = 0,
}: {
  storageKey: string
  defaultWidth?: number
  minWidth?: number
  maxWidth?: number
  maxRatio?: number
  /** Optional sibling panel. Render it only when the returned reservedWidth is nonzero. */
  reservedWidth?: number
  minMainWidth?: number
}) {
  const [preferredWidth, setPreferredWidth] = useState(() => {
    try {
      const stored = typeof window === "undefined" ? null : window.localStorage.getItem(storageKey)
      const value = Number(stored)
      if (stored?.trim() && Number.isFinite(value)) return Math.round(value)
    } catch {
      // Storage can be unavailable in private or restricted contexts.
    }
    return defaultWidth
  })
  const [container, containerRef] = useState<HTMLElement | null>(null)
  const [containerWidth, setContainerWidth] = useState(0)
  const [dragging, setDragging] = useState(false)
  const dragCleanup = useRef<(() => void) | null>(null)

  useLayoutEffect(() => {
    if (!container) return
    const measure = () => setContainerWidth(container.clientWidth)
    measure()
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", measure)
      return () => window.removeEventListener("resize", measure)
    }
    const observer = new ResizeObserver(measure)
    observer.observe(container)
    return () => observer.disconnect()
  }, [container])

  // Measure inside the navigation shell. Drop the optional panel before narrowing the tutor.
  const reserved = containerWidth >= reservedWidth + minMainWidth + minWidth ? reservedWidth : 0
  const available = containerWidth - reserved
  const limit = available > 0
    ? Math.min(maxWidth, Math.max(minWidth, Math.floor(available * maxRatio)), Math.max(0, available - minMainWidth))
    : maxWidth
  const clamp = (value: number) => Math.min(limit, Math.max(minWidth, Math.round(value)))
  const width = clamp(preferredWidth)
  const setWidth = (value: number) => {
    if (Number.isFinite(value)) setPreferredWidth(clamp(value))
  }
  const resetWidth = () => setPreferredWidth(defaultWidth)
  const stopDrag = useCallback(() => dragCleanup.current?.(), [])

  useEffect(() => {
    if (dragging) return
    try {
      window.localStorage.setItem(storageKey, String(preferredWidth))
    } catch {
      // Resizing still works for the current page.
    }
  }, [dragging, preferredWidth, storageKey])

  const startDrag = (event: PointerEvent<HTMLElement>, side: RailSide) => {
    if (event.button !== 0 || activeDragOwner) return
    const handle = event.currentTarget
    const { pointerId, clientX: startX } = event
    const { style } = document.body
    const { userSelect, cursor } = style
    const direction = side === "left" ? 1 : -1

    event.preventDefault()
    handle.focus({ preventScroll: true })
    window.getSelection()?.removeAllRanges()
    handle.setPointerCapture(pointerId)
    activeDragOwner = handle
    style.userSelect = "none"
    style.cursor = "col-resize"
    setDragging(true)

    const move = (pointer: globalThis.PointerEvent) => {
      if (pointer.pointerId === pointerId) setWidth(width + (pointer.clientX - startX) * direction)
    }
    const end = (pointer: globalThis.PointerEvent) => {
      if (pointer.pointerId === pointerId) stopDrag()
    }
    dragCleanup.current = () => {
      if (activeDragOwner !== handle) return
      dragCleanup.current = null
      handle.removeEventListener("pointermove", move)
      handle.removeEventListener("pointerup", end)
      handle.removeEventListener("pointercancel", end)
      handle.removeEventListener("lostpointercapture", end)
      if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId)
      style.userSelect = userSelect
      style.cursor = cursor
      activeDragOwner = null
      setDragging(false)
    }
    handle.addEventListener("pointermove", move)
    handle.addEventListener("pointerup", end)
    handle.addEventListener("pointercancel", end)
    handle.addEventListener("lostpointercapture", end)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLElement>, side: RailSide) => {
    switch (event.key) {
      case "ArrowLeft":
      case "ArrowRight": {
        const delta = event.key === "ArrowLeft" ? -24 : 24
        setWidth(width + (side === "left" ? delta : -delta))
        break
      }
      case "Home":
      case "End":
        resetWidth()
        break
      default:
        return
    }
    event.preventDefault()
    event.stopPropagation()
  }

  return {
    width, dragging, setWidth, resetWidth, startDrag, stopDrag, onKeyDown, containerRef,
    minWidth: Math.min(minWidth, limit), maxWidth: limit, reservedWidth: reserved,
  }
}

export function RailResizeHandle({
  rail, side, className,
}: {
  rail: ReturnType<typeof useResizableRailWidth>
  side: RailSide
  className?: string
}) {
  const { stopDrag } = rail
  useLayoutEffect(() => stopDrag, [side, stopDrag])

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="调整 AI 侧栏宽度"
      aria-valuemin={rail.minWidth}
      aria-valuemax={rail.maxWidth}
      aria-valuenow={rail.width}
      tabIndex={0}
      data-no-tip
      onPointerDown={(event) => rail.startDrag(event, side)}
      onTouchStart={(event) => event.stopPropagation()}
      onTouchEnd={(event) => event.stopPropagation()}
      onKeyDown={(event) => rail.onKeyDown(event, side)}
      onDoubleClick={rail.resetWidth}
      className={cn(
        "group absolute inset-y-0 z-10 hidden w-2.5 touch-none cursor-col-resize select-none items-stretch justify-center outline-none md:flex",
        side === "left" ? "-right-[5px]" : "-left-[5px]",
        className,
      )}
    >
      <span
        aria-hidden
        className={cn("pointer-events-none w-0.5", rail.dragging
          ? "bg-sea"
          : "bg-transparent group-hover:bg-sea/50 group-focus-visible:bg-sea")}
      />
    </div>
  )
}
