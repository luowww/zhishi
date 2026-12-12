const LOOKUP_DELAY_KEY = "zhishi.reading.lookupDelayMs"
export const DEFAULT_LOOKUP_DELAY_MS = 200
export const MIN_LOOKUP_DELAY_MS = 50
export const MAX_LOOKUP_DELAY_MS = 1000

export function getLookupDelayMs(): number {
  try {
    const raw = Number(localStorage.getItem(LOOKUP_DELAY_KEY))
    if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_LOOKUP_DELAY_MS
    return Math.min(MAX_LOOKUP_DELAY_MS, Math.max(MIN_LOOKUP_DELAY_MS, Math.round(raw)))
  } catch {
    return DEFAULT_LOOKUP_DELAY_MS
  }
}

export function setLookupDelayMs(value: number): number {
  const next = Math.min(MAX_LOOKUP_DELAY_MS, Math.max(MIN_LOOKUP_DELAY_MS, Math.round(value)))
  try {
    localStorage.setItem(LOOKUP_DELAY_KEY, String(next))
    window.dispatchEvent(new Event("zhishi:reading-prefs"))
  } catch {
    /* localStorage 不可用时只影响本机偏好 */
  }
  return next
}
