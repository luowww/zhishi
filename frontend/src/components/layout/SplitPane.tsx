import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import type { CSSProperties, ReactNode } from "react"
import { cn } from "@/lib/utils"

/** 分隔条宽度（px）：与下面的 w-1.5 保持一致，算可用宽度时要扣掉 */
const HANDLE_WIDTH = 6
/** 比例硬边界：再窄也要给对面留一点 */
const RATIO_MIN = 0.05
const RATIO_MAX = 0.95
/** 方向键微调步长（按住 Shift 走大步） */
const KEY_STEP = 0.02
const KEY_STEP_BIG = 0.1

export interface SplitPaneProps {
  /** 左栏（宽屏）/ 上栏（窄屏堆叠） */
  left: ReactNode
  /** 右栏（宽屏）/ 下栏（窄屏堆叠） */
  right: ReactNode
  /**
   * 比例持久化的 localStorage 键。
   * 不传则比例只存在内存里，刷新回默认值。
   */
  storageKey?: string
  /** 默认左栏占比（0~1），双击分隔条也回到这个值 */
  defaultRatio?: number
  /** 左栏最小宽度 px：拖动不会把内容压塌 */
  leftMinWidth?: number
  /** 右栏最小宽度 px */
  rightMinWidth?: number
  /** 视口窄于该值时上下堆叠、不渲染拖拽条（默认 768，即 < md） */
  stackBelow?: number
  /** 比例变化回调（拖动/键盘微调/双击复位都会触发） */
  onRatioChange?: (ratio: number) => void
  className?: string
  leftClassName?: string
  rightClassName?: string
  /** 分隔条的无障碍名称 */
  separatorLabel?: string
}

/** 由「容器宽度 + 两栏最小宽度」算出比例的可行区间 */
function ratioBounds(width: number, leftMinWidth: number, rightMinWidth: number) {
  let lo = RATIO_MIN
  let hi = RATIO_MAX
  const avail = width - HANDLE_WIDTH
  if (avail > 0) {
    const loPx = leftMinWidth / avail
    const hiPx = 1 - rightMinWidth / avail
    lo = Math.max(lo, Math.min(loPx, RATIO_MAX))
    // 容器窄到两边都放不下时，hi 兜底到 lo，避免出现 lo > hi 的死区间
    hi = Math.min(hi, Math.max(hiPx, lo))
  }
  return { lo, hi }
}

function clampRatio(next: number, width: number, leftMinWidth: number, rightMinWidth: number) {
  const { lo, hi } = ratioBounds(width, leftMinWidth, rightMinWidth)
  if (!Number.isFinite(next)) return (lo + hi) / 2
  return Math.min(hi, Math.max(lo, next))
}

function readStoredRatio(storageKey: string | undefined): number | null {
  if (!storageKey) return null
  try {
    const raw = localStorage.getItem(storageKey)
    if (raw === null) return null
    const n = Number(raw)
    return Number.isFinite(n) ? n : null
  } catch {
    return null
  }
}

function writeStoredRatio(storageKey: string | undefined, ratio: number) {
  if (!storageKey) return
  try {
    localStorage.setItem(storageKey, String(Number(ratio.toFixed(4))))
  } catch {
    /* ignore */
  }
}

function clearStoredRatio(storageKey: string | undefined) {
  if (!storageKey) return
  try {
    localStorage.removeItem(storageKey)
  } catch {
    /* ignore */
  }
}

/**
 * 左右两栏 + 中间可拖拽分隔条。
 *
 * - 鼠标 / 触摸都能拖，拖动实时改比例（比例是左栏占比 0~1）
 * - 比例写 localStorage（`storageKey`），刷新后恢复；双击分隔条回到默认比例
 * - 两栏都有最小宽度，拖到头就停住，不会把内容压塌
 * - 视口 < `stackBelow`（默认 768）时改成上下堆叠、不渲染拖拽条（上下等高）
 * - 分隔条 `role="separator"`，可 Tab 聚焦，方向键微调、Home/End 到两端
 */
export function SplitPane({
  left,
  right,
  storageKey,
  defaultRatio = 0.5,
  leftMinWidth = 280,
  rightMinWidth = 280,
  stackBelow = 768,
  onRatioChange,
  className,
  leftClassName,
  rightClassName,
  separatorLabel = "调整两栏宽度",
}: SplitPaneProps) {
  const rootRef = useRef<HTMLDivElement>(null)
  const [ratio, setRatio] = useState<number>(() => {
    const stored = readStoredRatio(storageKey)
    return stored ?? defaultRatio
  })
  const [containerWidth, setContainerWidth] = useState(0)
  const [stacked, setStacked] = useState(() => {
    if (typeof window === "undefined") return false
    return window.innerWidth < stackBelow
  })
  const [dragging, setDragging] = useState(false)
  const ratioRef = useRef(ratio)

  useEffect(() => {
    ratioRef.current = ratio
  }, [ratio])

  // 容器宽度：ResizeObserver + window resize 兜底（jsdom 里没有 ResizeObserver 也能跑）
  // 首次量宽放在 ref 回调里（挂载即量），effect 里只订阅变化，避免 effect 里同步 setState
  const measureNow = useCallback(() => {
    const el = rootRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const w = rect.width || el.clientWidth || el.offsetWidth || 0
    setContainerWidth(Math.round(w))
  }, [])

  const setRootRef = useCallback(
    (el: HTMLDivElement | null) => {
      rootRef.current = el
      measureNow()
    },
    [measureNow],
  )

  useLayoutEffect(() => {
    const el = rootRef.current
    let ro: ResizeObserver | undefined
    if (el && typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(measureNow)
      ro.observe(el)
    }
    window.addEventListener("resize", measureNow)
    return () => {
      ro?.disconnect()
      window.removeEventListener("resize", measureNow)
    }
  }, [measureNow])

  // 窄屏判定：视口宽度变化时重算（< stackBelow 就堆叠）
  useEffect(() => {
    const onResize = () => setStacked(window.innerWidth < stackBelow)
    onResize()
    window.addEventListener("resize", onResize)
    return () => window.removeEventListener("resize", onResize)
  }, [stackBelow])

  const bounds = useMemo(
    () => ratioBounds(containerWidth, leftMinWidth, rightMinWidth),
    [containerWidth, leftMinWidth, rightMinWidth],
  )

  const effectiveRatio = useMemo(
    () => clampRatio(ratio, containerWidth, leftMinWidth, rightMinWidth),
    [ratio, containerWidth, leftMinWidth, rightMinWidth],
  )

  const onRatioChangeRef = useRef(onRatioChange)
  useEffect(() => {
    onRatioChangeRef.current = onRatioChange
  }, [onRatioChange])
  useEffect(() => {
    onRatioChangeRef.current?.(effectiveRatio)
  }, [effectiveRatio])

  const dragRef = useRef<{ startX: number; startRatio: number; avail: number } | null>(null)

  const moveDrag = useCallback(
    (clientX: number) => {
      const drag = dragRef.current
      if (!drag) return
      const next = drag.startRatio + (clientX - drag.startX) / drag.avail
      setRatio(clampRatio(next, containerWidth, leftMinWidth, rightMinWidth))
    },
    [containerWidth, leftMinWidth, rightMinWidth],
  )

  const endDrag = useCallback(() => {
    if (!dragRef.current) return
    dragRef.current = null
    setDragging(false)
    document.body.style.cursor = ""
    document.body.style.userSelect = ""
    writeStoredRatio(storageKey, ratioRef.current)
  }, [storageKey])

  const beginDrag = useCallback(
    (clientX: number) => {
      dragRef.current = {
        startX: clientX,
        startRatio: effectiveRatio,
        // 可用宽度至少要 > 0，否则拖动会算出 Infinity
        avail: Math.max(1, containerWidth - HANDLE_WIDTH),
      }
      setDragging(true)
      document.body.style.cursor = "col-resize"
      document.body.style.userSelect = "none"
    },
    [containerWidth, effectiveRatio],
  )

  // 拖拽过程中的全局监听：挂在 window 上，指针滑出分隔条也不丢
  useEffect(() => {
    if (!dragging) return

    const onMouseMove = (e: MouseEvent) => moveDrag(e.clientX)
    const onTouchMove = (e: TouchEvent) => {
      const t = e.touches[0]
      if (!t) return
      e.preventDefault()
      moveDrag(t.clientX)
    }

    window.addEventListener("mousemove", onMouseMove)
    window.addEventListener("mouseup", endDrag)
    window.addEventListener("touchmove", onTouchMove, { passive: false })
    window.addEventListener("touchend", endDrag)
    window.addEventListener("touchcancel", endDrag)
    return () => {
      window.removeEventListener("mousemove", onMouseMove)
      window.removeEventListener("mouseup", endDrag)
      window.removeEventListener("touchmove", onTouchMove)
      window.removeEventListener("touchend", endDrag)
      window.removeEventListener("touchcancel", endDrag)
    }
  }, [dragging, moveDrag, endDrag])

  // 卸载时把拖拽留下的全局样式清掉
  useEffect(() => {
    return () => {
      document.body.style.cursor = ""
      document.body.style.userSelect = ""
    }
  }, [])

  const resetRatio = useCallback(() => {
    const next = clampRatio(defaultRatio, containerWidth, leftMinWidth, rightMinWidth)
    setRatio(next)
    // 回到默认 = 忘掉用户偏好，将来默认值调整也能生效
    clearStoredRatio(storageKey)
    onRatioChangeRef.current?.(next)
  }, [containerWidth, defaultRatio, leftMinWidth, rightMinWidth, storageKey])

  const onSeparatorKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      const step = e.shiftKey ? KEY_STEP_BIG : KEY_STEP
      let next: number | null = null
      if (e.key === "ArrowLeft") next = effectiveRatio - step
      else if (e.key === "ArrowRight") next = effectiveRatio + step
      else if (e.key === "Home") next = bounds.lo
      else if (e.key === "End") next = bounds.hi
      if (next === null) return
      e.preventDefault()
      const value = clampRatio(next, containerWidth, leftMinWidth, rightMinWidth)
      setRatio(value)
      writeStoredRatio(storageKey, value)
    },
    [effectiveRatio, bounds.lo, bounds.hi, containerWidth, leftMinWidth, rightMinWidth, storageKey],
  )

  const leftStyle: CSSProperties | undefined = stacked
    ? undefined
    : {
        flexBasis: `${(effectiveRatio * 100).toFixed(2)}%`,
        flexGrow: 0,
        flexShrink: 1,
        minWidth: leftMinWidth,
      }

  const rightStyle: CSSProperties | undefined = stacked
    ? undefined
    : { flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: rightMinWidth }

  return (
    <div
      ref={setRootRef}
      data-split-pane=""
      data-stacked={stacked ? "true" : "false"}
      className={cn("flex w-full min-w-0 min-h-0", stacked ? "flex-col" : "flex-row", className)}
    >
      <div
        data-split-pane-left=""
        className={cn("min-w-0 min-h-0", stacked ? "flex-1" : "overflow-hidden", leftClassName)}
        style={leftStyle}
      >
        {left}
      </div>

      {!stacked && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={separatorLabel}
          aria-valuenow={Math.round(effectiveRatio * 100)}
          aria-valuemin={Math.round(bounds.lo * 100)}
          aria-valuemax={Math.round(bounds.hi * 100)}
          tabIndex={0}
          title="拖动调整宽度，双击复位"
          data-dragging={dragging ? "true" : "false"}
          onMouseDown={(e) => {
            e.preventDefault()
            beginDrag(e.clientX)
          }}
          onTouchStart={(e) => {
            const t = e.touches[0]
            if (!t) return
            beginDrag(t.clientX)
          }}
          onDoubleClick={resetRatio}
          onKeyDown={onSeparatorKeyDown}
          style={{ touchAction: "none" }}
          className={cn(
            "group relative shrink-0 w-1.5 flex items-center justify-center",
            "cursor-col-resize select-none outline-none",
            "focus-visible:ring-2 focus-visible:ring-sea/40 rounded-full",
          )}
        >
          <span
            className={cn(
              "h-10 w-1 rounded-full bg-line-soft transition-colors",
              "group-hover:bg-sea/50 group-active:bg-sea",
              dragging && "bg-sea",
            )}
          />
        </div>
      )}

      <div
        data-split-pane-right=""
        className={cn("min-w-0 min-h-0", stacked ? "flex-1" : "overflow-hidden", rightClassName)}
        style={rightStyle}
      >
        {right}
      </div>
    </div>
  )
}
