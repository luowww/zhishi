import type { StudySchedule } from "./planningApi"

// Read civil time in the planning zone, including changes in the UTC offset.
export function studyDayClock(plan?: Pick<StudySchedule, "today" | "timezone" | "day_boundary_hour">, observedAt = Date.now()) {
  const format = (timeZone?: string) => new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23",
  })
  let formatter: Intl.DateTimeFormat
  try { formatter = format(plan?.timezone) }
  catch { formatter = format() }
  const boundary = plan?.day_boundary_hour ?? 4
  const civilDay = (time: number) => {
    const parts = Object.fromEntries(formatter.formatToParts(time).map(({ type, value }) => [type, value]))
    const date = new Date(`${parts.year}-${parts.month}-${parts.day}T00:00:00Z`)
    if (Number(parts.hour) < boundary) date.setUTCDate(date.getUTCDate() - 1)
    return date.getTime() / 86_400_000
  }
  const observedDay = civilDay(observedAt)
  const serverDay = plan ? Date.parse(plan.today) / 86_400_000 : observedDay
  return {
    today(time = Date.now()) {
      const date = new Date((serverDay + civilDay(time) - observedDay) * 86_400_000)
      return `${String(date.getUTCFullYear()).padStart(4, "0")}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")}`
    },
    nextBoundary(time = Date.now()) {
      const day = civilDay(time)
      let lower = time
      let upper = time + 36 * 3_600_000
      while (upper - lower > 1) {
        const middle = Math.floor((lower + upper) / 2)
        if (civilDay(middle) > day) upper = middle
        else lower = middle
      }
      return upper
    },
  }
}
