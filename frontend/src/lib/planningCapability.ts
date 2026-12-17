const unavailable = new Set<string>()
let generation = 0
const listeners = new Set<() => void>()

export const planningGeneration = () => generation
export function subscribePlanningGeneration(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function resetPlanningCapability() {
  unavailable.clear()
  generation += 1
  listeners.forEach((listener) => listener())
}

export function planningCapability(apiBase: string, userId: string) {
  const key = JSON.stringify([apiBase, userId])
  const requestGeneration = generation
  return {
    unavailable: unavailable.has(key),
    markUnavailable() {
      if (requestGeneration === generation) unavailable.add(key)
    },
  }
}
