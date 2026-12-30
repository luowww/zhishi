import type { UpdateHighlight, UpdateRelease, UpdateState } from "@/types/electron"

export const HIGHLIGHT_LABELS: Record<string, string> = {
  new: "新增",
  improve: "优化",
  fix: "修复",
}

export const SNOOZE_STORAGE_KEY = "zhujian.update.snooze"
export const SNOOZE_MS = 24 * 60 * 60 * 1000

export interface ResolvedUpdateNotes {
  /** 数据来源：结构化要点 > notes 纯文本 > 内置通用文案 */
  source: "highlights" | "notes" | "fallback"
  highlights: UpdateHighlight[]
  lines: string[]
  fallback: string
}

function cleanHighlights(raw: unknown): UpdateHighlight[] {
  if (!Array.isArray(raw)) return []
  const out: UpdateHighlight[] = []
  for (const item of raw) {
    if (!item || typeof item !== "object") continue
    const text =
      typeof (item as { text?: unknown }).text === "string"
        ? (item as { text: string }).text.trim()
        : ""
    if (!text) continue
    const rawType = (item as { type?: unknown }).type
    const type: UpdateHighlight["type"] =
      rawType === "new" || rawType === "improve" || rawType === "fix" ? rawType : "note"
    out.push({ type, text: text.slice(0, 120) })
    if (out.length >= 12) break
  }
  return out
}

function splitNoteLines(notes?: string): string[] {
  if (!notes) return []
  return notes
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 12)
}

export function cleanReleases(raw: unknown): UpdateRelease[] {
  if (!Array.isArray(raw)) return []
  const out: UpdateRelease[] = []
  for (const item of raw) {
    if (!item || typeof item !== "object") continue
    const version =
      typeof (item as { version?: unknown }).version === "string"
        ? (item as { version: string }).version.trim().replace(/^v/i, "")
        : ""
    if (!version) continue
    const date =
      typeof (item as { date?: unknown }).date === "string"
        ? (item as { date: string }).date.trim().slice(0, 32)
        : ""
    out.push({ version, date, highlights: cleanHighlights((item as { highlights?: unknown }).highlights) })
    if (out.length >= 30) break
  }
  return out
}

export function fallbackUpdateText(updateType?: string, latestVersion?: string): string {
  const version = latestVersion ? ` v${latestVersion}` : ""
  switch (updateType) {
    case "installer":
      return `本次为完整版本更新${version}，升级过程会保留你的题库、笔记与登录状态。`
    case "runtime":
      return `本次更新包含服务与稳定性改进${version}，不影响你的学习数据。`
    case "frontend":
      return `本次更新包含界面与功能改进${version}，不影响你的学习数据。`
    default:
      return `本次更新包含问题修复与体验优化${version}，不影响你的学习数据。`
  }
}

export function resolveUpdateNotes(
  state: Pick<UpdateState, "highlights" | "notes" | "updateType" | "latestVersion"> | null | undefined,
): ResolvedUpdateNotes {
  const highlights = cleanHighlights(state?.highlights)
  const lines = splitNoteLines(state?.notes)
  const fallback = fallbackUpdateText(state?.updateType, state?.latestVersion)
  if (highlights.length > 0) return { source: "highlights", highlights, lines, fallback }
  if (lines.length > 0) return { source: "notes", highlights, lines, fallback }
  return { source: "fallback", highlights, lines, fallback }
}

export function formatUpdateSize(bytes?: number): string {
  if (!bytes || bytes <= 0) return ""
  const mb = bytes / 1024 / 1024
  if (mb >= 100) return `${Math.round(mb)} MB`
  return `${mb.toFixed(1)} MB`
}

function storageOrNull(explicit?: Storage): Storage | null {
  if (explicit) return explicit
  try {
    return typeof window !== "undefined" ? window.localStorage : null
  } catch {
    return null
  }
}

export function readUpdateSnooze(
  storage?: Storage,
): { version: string; until: number } | null {
  const store = storageOrNull(storage)
  if (!store) return null
  try {
    const raw = store.getItem(SNOOZE_STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as { version?: unknown; until?: unknown }
    if (typeof parsed.version !== "string" || typeof parsed.until !== "number") return null
    return { version: parsed.version, until: parsed.until }
  } catch {
    return null
  }
}

export function writeUpdateSnooze(
  version: string,
  now = Date.now(),
  storage?: Storage,
): { version: string; until: number } | null {
  if (!version) return null
  const value = { version, until: now + SNOOZE_MS }
  const store = storageOrNull(storage)
  if (!store) return value
  try {
    store.setItem(SNOOZE_STORAGE_KEY, JSON.stringify(value))
  } catch {
    /* 隐私模式等写不进去时仍按本次会话内静默处理 */
  }
  return value
}

export function isUpdateSnoozed(version: string, now = Date.now(), storage?: Storage): boolean {
  const snooze = readUpdateSnooze(storage)
  return Boolean(snooze && snooze.version === version && snooze.until > now)
}
