/**
 * 刷题画布：纯数据模型 + localStorage 读写。
 *
 * 把「向导选项 → 会话题目 / 创建参数」这层逻辑从组件里抽出来，方便单测。
 * 组件只负责渲染和调用 API（见 QuizCanvas.tsx / WizardView.tsx / RunView.tsx）。
 */

import type { QuizSession, QuizSessionSummary, Question } from "@/types"
import { QUIZ_TYPE_KEYS } from "@/features/quiz/quizStartSelection"

// ── 类型 ───────────────────────────────────────────────

export type QuizMode = "instant" | "deferred"

/** 难度排序：从低到高 / 乱序 / 从高到低 */
export type QuizOrder = "asc" | "shuffle" | "desc"

export type WizardOptions = {
  /** 选中的资料 id（可多本混合） */
  docIds: string[]
  mode: QuizMode
  /** 题目类型（按 UI 桶：题型 key 或 material）；空 = 全部 */
  types: string[]
  /** 抽题数量；0 = 全部 */
  count: number
  order: QuizOrder
  /** 不需要 Tina 辅导：开始后把画布铺满整页 */
  noAgent: boolean
  /** 每题限时（秒）；0 = 不限 */
  timeLimitSec: number
}

/** 一份资料的题目池（questionsApi.list 的结果） */
export type DocQuestionPool = {
  documentId: string
  questions: Question[]
}

/** 交给 quizApi.createSession 的请求体（mode 目前是后端已支持、但前端 api.ts 类型未声明的字段） */
export type CreateSessionBody = {
  document_id?: string
  question_ids: string[]
  title: string
  mode: QuizMode
  /** 从画布「开始刷题」永远开新会话；续刷走 landing 的「继续」 */
  resume: boolean
}

export type SessionSelection = {
  ids: string[]
  /** 过滤后、抽题前的可选题数（用于「没有题目」提示） */
  available: number
}

export type StoredWizardState = {
  step: number
  options: WizardOptions
}

export type StoredLastRun = {
  sessionId: string
  noAgent: boolean
}

type StorageLike = Pick<Storage, "getItem" | "setItem">

// ── 常量 ───────────────────────────────────────────────

export const WIZARD_STEPS = [
  { key: "docs", title: "选择资料", hint: "可以多本混着刷" },
  { key: "mode", title: "作答方式", hint: "即时判还是最后统算" },
  { key: "types", title: "题目类型", hint: "不限或只刷某几类" },
  { key: "count", title: "题目数量", hint: "这一组做几题" },
  { key: "order", title: "难度排序", hint: "从易到难或乱序" },
  { key: "extras", title: "额外选项", hint: "限时 / 不找 Tina" },
] as const

export const WIZARD_STEP_COUNT = WIZARD_STEPS.length

export const MODE_OPTIONS: ReadonlyArray<{ key: QuizMode; label: string; hint: string }> = [
  { key: "instant", label: "即时作答", hint: "每题提交后立刻判对错、看解析" },
  { key: "deferred", label: "统一作答结算", hint: "先把答案都记下来，最后一次性判分" },
]

export const TYPE_OPTIONS: ReadonlyArray<{ key: string; label: string; hint: string }> = [
  { key: "single_choice", label: "单选题", hint: "含判断题等单项选择" },
  { key: "multiple_choice", label: "多选题", hint: "选出所有正确项" },
  { key: "fill_blank", label: "填空题", hint: "按空填答案" },
  { key: "short_answer", label: "简答题", hint: "文字作答，AI 判分" },
  { key: "application", label: "应用题", hint: "解答题 / 计算题" },
  { key: "custom", label: "自定义题", hint: "HTML 交互题" },
  { key: "material", label: "材料题", hint: "阅读 / 完形整组带出" },
]

const KNOWN_TYPE_KEYS = new Set<string>(TYPE_OPTIONS.map((t) => t.key))

export const ORDER_OPTIONS: ReadonlyArray<{ key: QuizOrder; label: string; hint: string }> = [
  { key: "asc", label: "从低到高", hint: "简单 → 中等 → 困难" },
  { key: "shuffle", label: "乱序", hint: "随机打散，换换手感" },
  { key: "desc", label: "从高到低", hint: "困难 → 中等 → 简单" },
]

/** 3 / 5 / 10 / 20 / 全部（0 = 全部） */
export const COUNT_PRESETS: ReadonlyArray<number> = [3, 5, 10, 20, 0]

export const TIME_LIMIT_PRESETS: ReadonlyArray<number> = [0, 30, 60, 90, 120]
export const TIME_LIMIT_MIN = 0
export const TIME_LIMIT_MAX = 600
export const TIME_LIMIT_STEP = 5

export const WIZARD_STORAGE_KEY = "zhishi.dialogue.quizCanvas.wizard.v1"
export const LAST_RUN_STORAGE_KEY = "zhishi.dialogue.quizCanvas.lastRun.v1"

const DEFAULT_COUNT = 10

// ── 默认值 / 校验 ──────────────────────────────────────

export function defaultWizardOptions(): WizardOptions {
  return {
    docIds: [],
    mode: "instant",
    types: [],
    count: DEFAULT_COUNT,
    order: "shuffle",
    noAgent: false,
    timeLimitSec: 0,
  }
}

export function hasWizardProgress(options: WizardOptions): boolean {
  return options.docIds.length > 0
}

/** 第 step 步（1-based）能不能继续 */
export function canAdvance(step: number, options: WizardOptions): boolean {
  if (step <= 1) return options.docIds.length > 0
  return step <= WIZARD_STEP_COUNT
}

export function questionBucket(question: Question): string {
  if (question.material_id) return "material"
  return question.question_type || "single_choice"
}

export function filterQuestionsByTypes(questions: Question[], types: string[]): Question[] {
  if (!types.length) return [...questions]
  const wanted = new Set(types)
  return questions.filter((q) => wanted.has(questionBucket(q)))
}

export function orderQuestions(
  questions: Question[],
  order: QuizOrder,
  rng: () => number = Math.random,
): Question[] {
  const indexed = questions.map((question, index) => ({ question, index }))
  if (order === "shuffle") {
    const copy = [...indexed]
    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1))
      ;[copy[i], copy[j]] = [copy[j], copy[i]]
    }
    return copy.map((x) => x.question)
  }

  // 未标注难度的老题固定排在最后（两个方向都这样）
  const difficulty = (q: Question): number | null =>
    typeof q.difficulty === "number" ? q.difficulty : null
  indexed.sort((a, b) => {
    const da = difficulty(a.question)
    const db = difficulty(b.question)
    if (da == null && db == null) return a.index - b.index
    if (da == null) return 1
    if (db == null) return -1
    const diff = order === "asc" ? da - db : db - da
    return diff !== 0 ? diff : a.index - b.index
  })
  return indexed.map((x) => x.question)
}

/** 按题型桶轮转随机抽题，尽量让这一组题型均衡（与后端 balanced 的思路一致） */
export function sampleBalancedByBucket(
  questions: Question[],
  count: number,
  rng: () => number = Math.random,
): Question[] {
  if (count <= 0 || questions.length <= count) return [...questions]
  const buckets = new Map<string, Question[]>()
  for (const question of questions) {
    const key = questionBucket(question)
    const bucket = buckets.get(key)
    if (bucket) bucket.push(question)
    else buckets.set(key, [question])
  }
  const lists = [...buckets.values()].map((list) => [...list])
  const picked: Question[] = []
  while (picked.length < count && lists.some((list) => list.length > 0)) {
    for (const list of lists) {
      if (picked.length >= count) break
      if (!list.length) continue
      const index = Math.min(list.length - 1, Math.floor(rng() * list.length))
      picked.push(list.splice(index, 1)[0])
    }
  }
  return picked
}

/**
 * 从多本资料的题目池里选出这一场要刷的题。
 *
 * 多本混合 / 材料题 / 难度排序这些能力后端 createSession 不能在一次请求里同时表达，
 * 所以前端先按桶过滤 + 抽题 + 排序，再把结果作为 `question_ids` 交给后端
 * （后端仍会按材料把整组子题补齐）。
 */
export function selectQuestionsForSession(
  pools: DocQuestionPool[],
  options: WizardOptions,
  rng: () => number = Math.random,
): SessionSelection {
  const seen = new Set<string>()
  const all: Question[] = []
  for (const pool of pools) {
    for (const question of pool.questions) {
      if (!question?.id || seen.has(question.id)) continue
      seen.add(question.id)
      all.push(question)
    }
  }
  const filtered = filterQuestionsByTypes(all, options.types)
  const picked =
    options.count > 0 ? sampleBalancedByBucket(filtered, options.count, rng) : filtered
  const ordered = orderQuestions(picked, options.order, rng)
  return { ids: ordered.map((q) => q.id), available: filtered.length }
}

export function buildSessionTitle(docIds: string[], docNames: Record<string, string>): string {
  const names = docIds.map((id) => docNames[id]).filter((name): name is string => !!name)
  if (names.length === 0) return "刷题"
  if (names.length === 1) return clipTitle(names[0])
  const head = names.slice(0, 2).join(" + ")
  const more = names.length > 2 ? ` 等 ${names.length} 本` : ""
  return clipTitle(`多本混合：${head}${more}`)
}

const SESSION_TITLE_MAX = 60

function clipTitle(title: string): string {
  return title.length > SESSION_TITLE_MAX
    ? `${title.slice(0, SESSION_TITLE_MAX - 1)}…`
    : title
}

export function buildCreateSessionBody(
  options: WizardOptions,
  questionIds: string[],
  docNames: Record<string, string>,
): CreateSessionBody {
  const body: CreateSessionBody = {
    question_ids: questionIds,
    title: buildSessionTitle(options.docIds, docNames),
    mode: options.mode,
    resume: false,
  }
  // 单本时仍带上 document_id：历史列表能显示书名，正确率统计也落在该文档；
  // 多本混合没有 document_id 字段，只能靠 question_ids + 题目溯源。
  if (options.docIds.length === 1) body.document_id = options.docIds[0]
  return body
}

/** 从 getSession 的题目里定位「接着往下做」的位置：最后一道已答题之后 */
export function resumeIndex(questions: Array<{ answered?: boolean }>): {
  index: number
  allAnswered: boolean
} {
  if (!questions.length) return { index: 0, allAnswered: false }
  let lastAnswered = -1
  questions.forEach((question, index) => {
    if (question.answered) lastAnswered = index
  })
  if (lastAnswered >= questions.length - 1) {
    return { index: questions.length - 1, allAnswered: true }
  }
  return { index: lastAnswered + 1, allAnswered: false }
}

export function formatSeconds(totalSeconds: number): string {
  const value = Math.max(0, Math.floor(totalSeconds))
  const minutes = Math.floor(value / 60)
  const seconds = value % 60
  return `${minutes}:${String(seconds).padStart(2, "0")}`
}

export function accuracyPercent(correct: number, answered: number): number {
  if (answered <= 0) return 0
  return Math.round((correct / answered) * 100)
}

export function mergeSessionSummaries(
  active: QuizSession[],
  history: QuizSessionSummary[],
): QuizSessionSummary[] {
  const byId = new Map<string, QuizSessionSummary>()
  for (const session of history) byId.set(session.id, session)
  for (const session of active) {
    const prev = byId.get(session.id)
    // /active-sessions 会在 _session_out 之外补 document_name（前端类型里没有声明）
    const activeDocumentName = (session as QuizSession & { document_name?: string | null })
      .document_name
    byId.set(session.id, {
      ...prev,
      id: session.id,
      title: session.title,
      status: session.status,
      document_id: session.document_id,
      document_name: prev?.document_name ?? activeDocumentName ?? null,
      total_questions: session.total_questions,
      answered_count: session.answered_count,
      started_at: session.started_at,
      finished_at: session.finished_at,
    })
  }
  const sorted = [...byId.values()].sort((a, b) => {
    const at = a.started_at || ""
    const bt = b.started_at || ""
    return bt.localeCompare(at)
  })
  // 旧数据里同一场练习可能被重复创建成多条；landing 只展示一条，避免「最近刷题」重复。
  const seen = new Set<string>()
  return sorted.filter((session) => {
    const key = [
      session.title || "",
      session.document_id || "",
      session.total_questions ?? "",
      session.answered_count ?? "",
    ].join("|")
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

export function extractQuestions(result: unknown): Question[] {
  if (Array.isArray(result)) return result as Question[]
  const record = asRecord(result)
  if (record) {
    if (Array.isArray(record.questions)) return record.questions as Question[]
    if (Array.isArray(record.data)) return record.data as Question[]
  }
  return []
}

// ── localStorage ───────────────────────────────────────

export function getBrowserStorage(): StorageLike | null {
  try {
    if (typeof window === "undefined") return null
    return window.localStorage
  } catch {
    return null
  }
}

export function readWizardState(storage: StorageLike | null): StoredWizardState {
  const raw = safeGet(storage, WIZARD_STORAGE_KEY)
  if (!raw) return { step: 1, options: defaultWizardOptions() }
  const parsed = parseJson(raw)
  const record = asRecord(parsed)
  if (!record) return { step: 1, options: defaultWizardOptions() }
  return {
    step: clampInt(record.step, 1, WIZARD_STEP_COUNT, 1),
    options: normalizeWizardOptions(record.options),
  }
}

export function writeWizardState(storage: StorageLike | null, state: StoredWizardState): void {
  safeSet(
    storage,
    WIZARD_STORAGE_KEY,
    JSON.stringify({ step: state.step, options: state.options }),
  )
}

export function readLastRun(storage: StorageLike | null): StoredLastRun | null {
  const raw = safeGet(storage, LAST_RUN_STORAGE_KEY)
  if (!raw) return null
  const record = asRecord(parseJson(raw))
  if (!record) return null
  const sessionId = typeof record.sessionId === "string" ? record.sessionId.trim() : ""
  if (!sessionId) return null
  return { sessionId, noAgent: record.noAgent === true }
}

export function writeLastRun(storage: StorageLike | null, run: StoredLastRun): void {
  safeSet(storage, LAST_RUN_STORAGE_KEY, JSON.stringify(run))
}

export function normalizeWizardOptions(raw: unknown): WizardOptions {
  const base = defaultWizardOptions()
  const record = asRecord(raw)
  if (!record) return base

  const docIds = Array.isArray(record.docIds)
    ? dedupeStrings(record.docIds.filter((v): v is string => typeof v === "string"))
    : base.docIds
  const types = Array.isArray(record.types)
    ? dedupeStrings(
        record.types.filter(
          (v): v is string => typeof v === "string" && KNOWN_TYPE_KEYS.has(v),
        ),
      )
    : base.types
  const mode: QuizMode =
    record.mode === "instant" || record.mode === "deferred" ? record.mode : base.mode
  const order: QuizOrder =
    record.order === "asc" || record.order === "shuffle" || record.order === "desc"
      ? record.order
      : base.order
  return {
    docIds,
    mode,
    types,
    count: clampInt(record.count, 0, 500, base.count),
    order,
    noAgent: record.noAgent === true,
    timeLimitSec: clampInt(record.timeLimitSec, TIME_LIMIT_MIN, TIME_LIMIT_MAX, base.timeLimitSec),
  }
}

/** 题型常量由既有 quizStartSelection 提供；这里做一次兜底同步，避免两边漂移 */
export function knownTypeKeys(): readonly string[] {
  return QUIZ_TYPE_KEYS.filter((key) => KNOWN_TYPE_KEYS.has(key))
}

// ── 小工具 ─────────────────────────────────────────────

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const num = typeof value === "number" ? value : Number.NaN
  if (!Number.isFinite(num)) return fallback
  return Math.max(min, Math.min(max, Math.round(num)))
}

function dedupeStrings(values: string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const value of values) {
    const text = value.trim()
    if (!text || seen.has(text)) continue
    seen.add(text)
    out.push(text)
  }
  return out
}

function safeGet(storage: StorageLike | null, key: string): string | null {
  if (!storage) return null
  try {
    return storage.getItem(key)
  } catch {
    return null
  }
}

function safeSet(storage: StorageLike | null, key: string, value: string): void {
  if (!storage) return
  try {
    storage.setItem(key, value)
  } catch {
    /* 隐私模式 / 配额满：持久化失败不影响刷题 */
  }
}
