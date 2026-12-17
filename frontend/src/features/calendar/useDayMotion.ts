import { useState } from "react"

// Bind the direction to the day the user chose. Clock updates have no gesture.
export function useDayMotion(selected: string) {
  const [motion, setMotion] = useState<{ date: string; className: string; pending?: string }>({
    date: selected, className: "",
  })
  // Router navigation may commit after the click. Consume its direction once.
  if (motion.date !== selected) {
    setMotion({ date: selected, className: motion.pending === selected ? motion.className : "" })
  }
  function animateSelection(date: string) {
    if (date === selected) return
    setMotion({ date: selected, pending: date, className: date > selected ? "animate-day-next" : "animate-day-prev" })
  }
  return { animateSelection, dayMotionClass: motion.pending ? "" : motion.className }
}
