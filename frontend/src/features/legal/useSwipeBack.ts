import { useRef, type TouchEvent } from "react"

/**
 * 移动端横向滑动返回：左滑或右滑都可以触发。
 * - 只在单指触摸、横向位移明显大于纵向位移时触发，避免和上下滚动抢手势；
 * - 竖直滚动、多指缩放、轻点均不触发。
 */
export function useSwipeBack(onBack: () => void, threshold = 56) {
  const startRef = useRef<{ x: number; y: number; id: number } | null>(null)

  const onTouchStart = (event: TouchEvent<HTMLElement>) => {
    if (event.touches.length !== 1) {
      startRef.current = null
      return
    }
    const touch = event.touches[0]
    startRef.current = { x: touch.clientX, y: touch.clientY, id: touch.identifier }
  }

  const onTouchEnd = (event: TouchEvent<HTMLElement>) => {
    const start = startRef.current
    startRef.current = null
    if (!start) return
    const touch = event.changedTouches[0]
    if (!touch || touch.identifier !== start.id) return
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
