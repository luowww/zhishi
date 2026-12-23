import { useRef, type TouchEvent } from "react"

const DEFAULT_EDGE_WIDTH = 40
const DEFAULT_MAX_DURATION_MS = 600
const SCROLL_TOLERANCE = 4

type SwipeStart = {
  x: number
  y: number
  id: number
  startedAt: number
  scrollTop: number
  scroller: HTMLElement | null
}

type SwipeBackOptions = {
  /** 触发返回需要的最小横向位移（px） */
  threshold?: number
  /** 允许起手的左右边缘宽度（px） */
  edgeWidth?: number
  /** 单次手势最长时长（ms），超过视为慢拖不返回 */
  maxDurationMs?: number
}

/**
 * 移动端横向滑动返回：从容器左/右边缘起手，左滑或右滑都可以触发。
 *
 * 限制条件（避免误触）：
 * - 起始区域：触点必须在容器左右边缘 `edgeWidth` 以内；
 * - 时长：整个手势不超过 `maxDurationMs`；
 * - 滚动：内容滚动容器需停在顶部（scrollTop <= 0），且手势期间未发生纵向滚动；
 * - 方向：横向位移 ≥ threshold 且明显大于纵向位移；多指/轻点不触发。
 *
 * 滚动容器通过 `data-swipe-scroll` 标记；不标时以当前元素自身作为滚动容器。
 */
export function useSwipeBack(onBack: () => void, options: SwipeBackOptions = {}) {
  const threshold = options.threshold ?? 56
  const edgeWidth = options.edgeWidth ?? DEFAULT_EDGE_WIDTH
  const maxDurationMs = options.maxDurationMs ?? DEFAULT_MAX_DURATION_MS
  const startRef = useRef<SwipeStart | null>(null)

  const onTouchStart = (event: TouchEvent<HTMLElement>) => {
    if (event.touches.length !== 1) {
      startRef.current = null
      return
    }
    const el = event.currentTarget
    const touch = event.touches[0]
    const rect = el.getBoundingClientRect()
    const width = rect.width > 0 ? rect.width : window.innerWidth
    const left = rect.width > 0 ? rect.left : 0
    const offsetX = touch.clientX - left
    const nearEdge = offsetX <= edgeWidth || width - offsetX <= edgeWidth
    if (!nearEdge) {
      startRef.current = null
      return
    }

    const target = event.target instanceof Element ? event.target : null
    const scroller =
      target?.closest<HTMLElement>("[data-swipe-scroll]") ??
      el.querySelector<HTMLElement>("[data-swipe-scroll]") ??
      (el.hasAttribute("data-swipe-scroll") ? el : null)
    if (scroller && scroller.scrollTop > 0) {
      startRef.current = null
      return
    }
    startRef.current = {
      x: touch.clientX,
      y: touch.clientY,
      id: touch.identifier,
      startedAt: Date.now(),
      scrollTop: scroller ? scroller.scrollTop : 0,
      scroller,
    }
  }

  const onTouchEnd = (event: TouchEvent<HTMLElement>) => {
    const start = startRef.current
    startRef.current = null
    if (!start) return
    const touch = event.changedTouches[0]
    if (!touch || touch.identifier !== start.id) return
    if (Date.now() - start.startedAt > maxDurationMs) return
    if (start.scroller && Math.abs(start.scroller.scrollTop - start.scrollTop) > SCROLL_TOLERANCE) return
    const dx = touch.clientX - start.x
    const dy = touch.clientY - start.y
    if (Math.abs(dx) >= threshold && Math.abs(dx) > Math.abs(dy) * 1.4) {
      onBack()
    }
  }

  const onTouchCancel = () => {
    startRef.current = null
  }

  return { onTouchStart, onTouchEnd, onTouchCancel }
}
