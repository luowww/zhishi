/**
 * 「资料 / 伴读」画布的纯逻辑工具。
 *
 * 这里刻意不 import React、不碰网络，方便 vitest 直接测：
 *   - 段索引夹取、正文摘要、Tina 上下文拼装（壳层依赖这个格式）
 *   - 关键词高亮切分（CSS <mark> 用）
 *   - 解析稿按段落切虚拟段（后端 /segments 为空时兜底）
 *   - tip 本地兜底存储（后端笔记接口不可用时明确标注未同步）
 *   - 详情页的学习进度 / 刷题正确率汇总
 */

export type ReaderSegment = {
  id: string
  title?: string | null
  content: string
}

export type ReaderTip = {
  id: string
  /** 1 基段号；null 表示没定位到具体段 */
  page: number | null
  title?: string
  content: string
  createdAt?: string
  /** false = 只存在 localStorage，还没同步到后端 user_notes */
  synced: boolean
}

export const READER_INDEX_PREFIX = "zhishi.docs.reader.index."
export const LOCAL_TIPS_PREFIX = "zhishi.docs.localTips."

// ─── 小工具 ──────────────────────────────────────────────

function safeGet(key: string): string | null {
  try {
    if (typeof localStorage === "undefined") return null
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

function safeSet(key: string, value: string): void {
  try {
    if (typeof localStorage === "undefined") return
    localStorage.setItem(key, value)
  } catch {
    /* localStorage 满了/被禁用都不该炸画布 */
  }
}

/** 段索引夹到 [0, total-1]；空资料返回 0，非法数字也返回 0。 */
export function clampSegmentIndex(index: number, total: number): number {
  if (!Number.isFinite(total) || total <= 0) return 0
  const n = Math.trunc(index)
  if (!Number.isFinite(n)) return 0
  return Math.min(Math.max(n, 0), total - 1)
}

/** 压掉换行/连续空白，截到 max 个字符；给 Tina 上下文用。 */
export function snippetOf(text: string, max = 120): string {
  const normalized = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim()
  if (!normalized) return ""
  const limit = Math.max(0, Math.trunc(max) || 0)
  if (normalized.length <= limit) return normalized
  if (limit <= 1) return "…"
  return `${normalized.slice(0, limit - 1).trimEnd()}…`
}

/**
 * 拼「伴读上下文」发给 Tina。
 *
 * 格式固定，壳层/Tina 侧如果按行解析，请保持结构：
 *   【伴读上下文】
 *   资料：《书名》
 *   位置：第 N 段 / 共 M 段 · 小标题
 *   摘要：……
 *   选中：……（可选，用户划选的片段）
 *   我的问题：……
 */
export function buildReaderPrompt(input: {
  docName: string
  index: number
  total: number
  segmentTitle?: string | null
  content: string
  question: string
  selection?: string
}): string {
  const total = Math.max(1, Math.trunc(input.total) || 1)
  const position = clampSegmentIndex(input.index, total) + 1
  const docName = String(input.docName ?? "").trim() || "未命名资料"
  const title = String(input.segmentTitle ?? "").trim()
  const lines = [
    "【伴读上下文】",
    `资料：《${docName}》`,
    `位置：第 ${position} 段 / 共 ${total} 段${title ? ` · ${title}` : ""}`,
    `摘要：${snippetOf(input.content, 140) || "（这一段没有正文）"}`,
  ]
  const selection = snippetOf(input.selection ?? "", 80)
  if (selection) lines.push(`选中：${selection}`)
  const question = String(input.question ?? "").trim() || "请讲讲这一段。"
  lines.push(`我的问题：${question}`)
  return lines.join("\n")
}

// ─── 高亮 / 找词 ──────────────────────────────────────────

export type HighlightPart = { text: string; hit: boolean }

/** 大小写不敏感地切分文本，命中的片段 hit=true，给 <mark> 渲染。 */
export function splitHighlight(text: string, word: string): HighlightPart[] {
  const source = String(text ?? "")
  if (!source) return []
  const needle = String(word ?? "").trim()
  if (!needle) return [{ text: source, hit: false }]
  const lowerSource = source.toLowerCase()
  const lowerNeedle = needle.toLowerCase()
  const parts: HighlightPart[] = []
  let cursor = 0
  while (cursor < source.length) {
    const found = lowerSource.indexOf(lowerNeedle, cursor)
    if (found < 0) {
      parts.push({ text: source.slice(cursor), hit: false })
      break
    }
    if (found > cursor) parts.push({ text: source.slice(cursor, found), hit: false })
    parts.push({ text: source.slice(found, found + needle.length), hit: true })
    cursor = found + needle.length
  }
  return parts.length ? parts : [{ text: source, hit: false }]
}

/** 哪一段包含关键词；找不到或空词返回 -1。 */
export function findSegmentIndexWithWord(segments: ReaderSegment[], word: string): number {
  const needle = String(word ?? "").trim().toLowerCase()
  if (!needle) return -1
  return segments.findIndex((seg) => String(seg.content ?? "").toLowerCase().includes(needle))
}

// ─── 无分段接口时的兜底切段 ───────────────────────────────

/**
 * 把 parsed.md 按空行段落拼成虚拟段（每段尽量不超过 maxChars）。
 * 后端 /segments 还没生成时，阅读器仍然可以「上一段 / 下一段」。
 */
export function chunkTextToSegments(content: string, maxChars = 1200): ReaderSegment[] {
  const text = String(content ?? "")
    .replace(/\r\n?/g, "\n")
    .trim()
  if (!text) return []
  const limit = Math.max(80, Math.trunc(maxChars) || 1200)
  const paragraphs = text
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
  const chunks: string[] = []
  let buffer = ""

  const flush = () => {
    if (buffer.trim()) chunks.push(buffer.trim())
    buffer = ""
  }
  const pushLongParagraph = (paragraph: string) => {
    let rest = paragraph
    while (rest.length > limit) {
      chunks.push(rest.slice(0, limit).trim())
      rest = rest.slice(limit)
    }
    buffer = rest.trim()
  }

  for (const paragraph of paragraphs) {
    if (!buffer) {
      if (paragraph.length > limit) pushLongParagraph(paragraph)
      else buffer = paragraph
      continue
    }
    if (buffer.length + 2 + paragraph.length <= limit) {
      buffer = `${buffer}\n\n${paragraph}`
    } else {
      flush()
      if (paragraph.length > limit) pushLongParagraph(paragraph)
      else buffer = paragraph
    }
  }
  flush()

  return chunks.map((chunk, index) => ({ id: `chunk-${index}`, title: null, content: chunk }))
}

// ─── 阅读位置记忆 ─────────────────────────────────────────

export function readStoredReaderIndex(docId: string): number | null {
  if (!docId) return null
  const raw = safeGet(READER_INDEX_PREFIX + docId)
  if (raw == null || raw === "") return null
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 0) return null
  return Math.trunc(n)
}

export function writeStoredReaderIndex(docId: string, index: number): void {
  if (!docId || !Number.isFinite(index) || index < 0) return
  safeSet(READER_INDEX_PREFIX + docId, String(Math.trunc(index)))
}

// ─── tip 本地兜底 ────────────────────────────────────────

export function readLocalTips(docId: string): ReaderTip[] {
  if (!docId) return []
  const raw = safeGet(LOCAL_TIPS_PREFIX + docId)
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((item): item is Partial<ReaderTip> & { id: string; content: string } => {
        if (!item || typeof item !== "object") return false
        const record = item as Record<string, unknown>
        return typeof record.id === "string" && typeof record.content === "string"
      })
      .map((item) => ({
        id: item.id,
        page: typeof item.page === "number" && Number.isFinite(item.page) ? item.page : null,
        title: typeof item.title === "string" ? item.title : undefined,
        content: item.content,
        createdAt: typeof item.createdAt === "string" ? item.createdAt : undefined,
        synced: false,
      }))
  } catch {
    return []
  }
}

/** 本地追加一条（最多留 50 条），返回新数组；永远标记 synced=false。 */
export function appendLocalTip(docId: string, tip: ReaderTip): ReaderTip[] {
  const next = [{ ...tip, synced: false }, ...readLocalTips(docId).filter((t) => t.id !== tip.id)].slice(0, 50)
  if (docId) safeSet(LOCAL_TIPS_PREFIX + docId, JSON.stringify(next))
  return next
}

/** 本地未同步的排前面，同 id 以远端为准去重。 */
export function mergeTips(local: ReaderTip[], remote: ReaderTip[]): ReaderTip[] {
  const remoteIds = new Set(remote.map((tip) => tip.id))
  return [...local.filter((tip) => !remoteIds.has(tip.id)), ...remote]
}

// ─── 展示格式化 ───────────────────────────────────────────

export function formatRelativeTime(iso?: string | null): string {
  if (!iso) return ""
  // 后端有些时间戳不带时区（"2026-12-07 16:00:00"），前端 new Date 会当本地时间，
  // 在 UTC+8 就会出现「早 8 小时 / 未来时间」。缺时区时按 UTC 解释。
  const normalized = /(?:Z|[+-]\d{2}:?\d{2})$/.test(iso)
    ? iso
    : `${iso.replace(" ", "T")}Z`
  const ms = new Date(normalized).getTime()
  if (Number.isNaN(ms)) return ""
  const diff = Date.now() - ms
  if (diff < 60_000) return "刚刚"
  const minutes = Math.floor(diff / 60_000)
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时前`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${days} 天前`
  const d = new Date(ms)
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日`
}

export function formatWordCount(count?: number): string {
  if (count == null || !Number.isFinite(count) || count <= 0) return "字数未知"
  if (count >= 10_000) {
    const wan = count / 10_000
    return `${wan >= 10 ? Math.round(wan) : Math.round(wan * 10) / 10} 万字`
  }
  return `${Math.round(count)} 字`
}

export type DocStatusTone = "neutral" | "primary" | "success" | "warning" | "danger" | "info"

export function docStatusMeta(status?: string): { label: string; tone: DocStatusTone } {
  const s = String(status ?? "").toLowerCase()
  if (["indexed", "completed", "ready", "done", "parsed"].includes(s)) {
    return { label: "已解析", tone: "success" }
  }
  if (
    ["processing", "splitting", "indexing", "generating", "pending", "importing", "ocr"].includes(s)
  ) {
    return { label: "处理中", tone: "warning" }
  }
  if (["failed", "error"].includes(s)) return { label: "解析失败", tone: "danger" }
  if (s === "duplicate") return { label: "已在库", tone: "info" }
  return { label: status ? status : "未知状态", tone: "neutral" }
}

// ─── 详情页统计 ───────────────────────────────────────────

export type StudyPlanLike = {
  completed?: boolean
  status?: string | null
  progress?: { status?: string | null } | null
  updated_at?: string | null
}

export type StudyProgress = {
  completed: number
  total: number
  /** 0–100 整数 */
  ratio: number
  lastUpdated: string | null
}

export function computeStudyProgress(plans: StudyPlanLike[]): StudyProgress {
  const list = Array.isArray(plans) ? plans : []
  const completed = list.filter(
    (plan) => plan.completed === true || plan.progress?.status === "completed",
  ).length
  const total = list.length
  const ratio = total > 0 ? Math.round((completed / total) * 100) : 0
  const lastUpdated = list.reduce<string | null>((acc, plan) => {
    const value = plan.updated_at
    if (!value) return acc
    if (!acc) return value
    return new Date(value).getTime() > new Date(acc).getTime() ? value : acc
  }, null)
  return { completed, total, ratio, lastUpdated }
}

export type QuizSessionLike = {
  id: string
  document_id?: string | null
  status?: string | null
  total_questions?: number
  answered_count?: number
  started_at?: string | null
  finished_at?: string | null
}

export type QuizResultsLike = {
  correct_count?: number
  wrong_count?: number
  unknown_count?: number
} | null

export type QuizSummary = {
  sessionCount: number
  latestSessionId: string | null
  latestAnswered: number
  latestTotal: number
  latestAt: string | null
  correct: number | null
  wrong: number | null
  /** 0–100 整数；没有判题结果时为 null */
  accuracy: number | null
}

function sessionTime(session: QuizSessionLike): number {
  const raw = session.finished_at || session.started_at
  const ms = raw ? new Date(raw).getTime() : 0
  return Number.isFinite(ms) ? ms : 0
}

export function latestSessionForDoc(
  sessions: QuizSessionLike[],
  docId: string,
): QuizSessionLike | null {
  const scoped = (Array.isArray(sessions) ? sessions : []).filter(
    (session) => session.document_id === docId,
  )
  if (!scoped.length) return null
  return scoped.reduce((latest, session) =>
    sessionTime(session) > sessionTime(latest) ? session : latest,
  )
}

export function computeQuizSummary(
  sessions: QuizSessionLike[],
  docId: string,
  results: QuizResultsLike = null,
): QuizSummary {
  const scoped = (Array.isArray(sessions) ? sessions : []).filter(
    (session) => session.document_id === docId,
  )
  const latest = latestSessionForDoc(scoped, docId)
  const correct =
    results && typeof results.correct_count === "number" ? results.correct_count : null
  const wrong = results && typeof results.wrong_count === "number" ? results.wrong_count : null
  const rightWrong = (correct ?? 0) + (wrong ?? 0)
  const accuracy = correct != null && rightWrong > 0 ? Math.round(((correct ?? 0) / rightWrong) * 100) : null
  return {
    sessionCount: scoped.length,
    latestSessionId: latest?.id ?? null,
    latestAnswered: latest?.answered_count ?? 0,
    latestTotal: latest?.total_questions ?? 0,
    latestAt: latest?.finished_at || latest?.started_at || null,
    correct,
    wrong,
    accuracy,
  }
}

export type DocDetailData = {
  study: StudyProgress
  quiz: QuizSummary
}
