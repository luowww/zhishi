import { differenceInCalendarDays, format, isValid, parseISO } from "date-fns"

const isoDate = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)?)?$/
const timezoneSuffix = /(?:Z|[+-]\d{2}:?\d{2})$/
const readableDate = /^(?:今天|昨天)(?: \d{2}:\d{2})?$|^(?:\d{4}年)?\d{1,2}月\d{1,2}日$|^刚刚$|^\d+\s*(?:分钟|小时|天|周|个月|年)前$/

export function formatLearnerDate(value: string | null | undefined, now: Date): string {
  const text = value?.trim() ?? ""
  if (readableDate.test(text)) return text
  if (!isoDate.test(text)) return "—"

  const dateOnly = text.length === 10
  // SQLite timestamps without an explicit offset represent UTC.
  const date = parseISO(dateOnly || timezoneSuffix.test(text) ? text : `${text}Z`)
  if (!isValid(date)) return "—"

  const daysAgo = differenceInCalendarDays(now, date)
  if (daysAgo === 0 || daysAgo === 1) {
    const label = daysAgo === 0 ? "今天" : "昨天"
    return dateOnly ? label : `${label} ${format(date, "HH:mm")}`
  }
  return format(date, date.getFullYear() === now.getFullYear() ? "M月d日" : "yyyy年M月d日")
}
