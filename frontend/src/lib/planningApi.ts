import { z } from "zod"
import { getApiBase, UNAUTHORIZED_EVENT } from "./api"
import { planningCapability, planningGeneration } from "./planningCapability"
export { resetPlanningCapability } from "./planningCapability"

const date = z.iso.date()
const minutes = z.number().nonnegative()
const weekday = z.number().int().min(0).max(6)
const version = z.number().int().nonnegative()
const tags = z.array(z.string()).catch([]).default([])
const preferences = z.object({
  daily_minutes: minutes,
  weekend_enabled: z.boolean(),
  weekend_daily_minutes: minutes,
  catchup_weekdays: z.array(weekday).catch([]).default([]),
  rest_weekdays: z.array(weekday).catch([]).default([]),
  blocked_dates: z.array(date).catch([]).default([]),
  timezone: z.string().optional(),
})
const versionedPreferences = preferences.extend({ version })
const task = z.object({
  id: z.string(), goal_id: z.string().nullish(), stage_id: z.string().nullish(),
  task_date: date, original_date: date.nullish(), due_at: z.string().nullish(),
  title: z.string(), kind: z.string(), status: z.string(), estimated_minutes: minutes.optional(),
  completed_at: z.string().nullish(), locked: z.boolean().optional(), visual_state: z.string().optional(),
  adjustment_source: z.string().optional(), defer_reason: z.string().nullish(), defer_reason_tags: tags,
  href: z.string().refine((value) => /^\/(?!\/)[^\\\s]*$/.test(value)).nullish().catch(null),
})
const trace = z.object({
  task_id: z.string(), title: z.string(), original_date: date, moved_to_date: date,
  defer_reason: z.string().nullish(), defer_reason_tags: tags, adjustment_source: z.string().optional(),
})
const day = z.object({
  date, data_state: z.string().optional(), day_role: z.string().optional(),
  budget_minutes: minutes.optional(), planned_minutes: minutes.optional(), completed_minutes: minutes.optional(),
  load_state: z.enum(["light", "balanced", "full", "overloaded"]).optional().catch(undefined),
  tasks: z.array(task).default([]), deferred_out_traces: z.array(trace).default([]),
})
const plan = z.object({
  version, today: date, timezone: z.string(), day_boundary_hour: z.number().int().min(0).max(23),
  generated_at: z.string().optional(),
  goal: z.object({ id: z.string(), text: z.string(), valid_until: date.nullish(), status: z.string() }).nullish(),
  stages: z.array(z.unknown()).default([]), preferences: preferences.optional(),
  pace: z.object({ has_warning: z.boolean(), days_remaining: z.number().optional(), required_daily_minutes: minutes.optional(), summary: z.string().optional() }).nullish(),
  overdue_task_count: z.number().nonnegative().default(0), days: z.array(day).default([]),
})
const change = z.object({
  change_id: z.string(), task_id: z.string(), title: z.string(), from_date: date, to_date: date,
  estimated_minutes: minutes.optional(), reason_code: z.string().optional(), reason_tags: tags,
  reason: z.string(), load_before: minutes, load_after: minutes, budget_minutes: minutes,
})
const preview = z.object({
  id: z.string(), status: z.string(), base_version: version, created_at: z.string().optional(), expires_at: z.string().optional(),
  affected_dates: z.array(date).default([]), summary: z.string(), strategy_rationale: z.string(),
  changes: z.array(change).default([]), unresolved: z.array(z.unknown()).default([]),
})
const reminder = z.object({
  id: z.string(), kind: z.string(), dedupe_key: z.string().optional(), due_at: z.string().optional(),
  preview_id: z.string().nullish(), task_ids: z.array(z.string()).default([]), title: z.string().optional(),
  message: z.string().optional(), expires_at: z.string().nullish(),
})
const reminders = z.object({ items: z.array(reminder).default([]), next_cursor: z.string().nullish(), server_now: z.string().optional() })
const confirmation = z.object({
  preview_id: z.string(), status: z.literal("applied"), version,
  applied_changes: z.union([z.array(z.unknown()), z.number()]).optional(), affected_dates: z.array(date).default([]),
  applied_at: z.string().optional(), idempotent_replay: z.boolean().optional(),
})
const rejection = z.object({ preview_id: z.string(), status: z.literal("rejected"), resolved_at: z.string().optional() })

export type PlanningPreferences = z.infer<typeof preferences>
export type PlanningTask = z.infer<typeof task>
export type PlanningTrace = z.infer<typeof trace>
export type PlanningDay = z.infer<typeof day>
export type StudySchedule = z.infer<typeof plan>
export type PlanningPreview = z.infer<typeof preview>
export type PreviewMode = "reschedule" | "move_to_today" | "push_one_day"
export interface PreviewRequest {
  mode: PreviewMode
  from: string
  to: string
  task_ids?: string[]
  expected_version: number
}

type PlanningErrorKind = "unavailable" | "transient" | "conflict" | "expired" | "invalid"

export class PlanningError extends Error {
  readonly kind: PlanningErrorKind
  readonly status: number
  readonly code?: string

  constructor(kind: PlanningErrorKind, status: number, message: string, code?: string) {
    super(message)
    this.name = "PlanningError"
    this.kind = kind
    this.status = status
    this.code = code
  }
}

export function createPlanningApi(userId: string) {
  const base = getApiBase()
  const generation = planningGeneration()
  const isCurrent = () => generation === planningGeneration() && base === getApiBase()
  const assertCurrent = () => {
    if (!isCurrent()) throw new DOMException("Planning session changed", "AbortError")
  }

  async function send<T>(method: string, path: string, schema: z.ZodType<T>, options: {
    body?: unknown; key?: string; signal?: AbortSignal; resource?: boolean;
  } = {}): Promise<T> {
    assertCurrent()
    const capability = planningCapability(base, userId)
    if (capability.unavailable) throw new PlanningError("unavailable", 0, "动态排期尚未上线")
    const headers: Record<string, string> = { Accept: "application/json" }
    if (options.body !== undefined) headers["Content-Type"] = "application/json"
    if (options.key) headers["Idempotency-Key"] = options.key
    let response: Response
    let text: string
    try {
      response = await fetch(`${base}/api/v1/planning${path}`, {
        method, headers, credentials: "include", signal: options.signal,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
      })
      text = await response.text()
      options.signal?.throwIfAborted()
    } catch (error) {
      if (options.signal?.aborted || !isCurrent()) throw error
      throw new PlanningError("transient", 0, "暂时连不上排期服务")
    }
    assertCurrent()
    const { status } = response
    let data: unknown
    try {
      data = JSON.parse(text)
    } catch { /* A successful non-JSON response can be the SPA fallback. */ }
    const error = z.object({ detail: z.string().optional(), code: z.string().optional() }).safeParse(data).data
    const htmlFallback = response.ok && (response.headers.get("content-type")?.includes("text/html")
      || /^\s*<(?:!doctype\s+html|html)[\s>]/i.test(text))
    if (status === 501 || (status === 404 && !options.resource) || htmlFallback) {
      capability.markUnavailable()
      throw new PlanningError("unavailable", status, "动态排期尚未上线")
    }
    if (status === 401) window.dispatchEvent(new Event(UNAUTHORIZED_EVENT))
    if (!response.ok) {
      const kind = status >= 500 ? "transient" : status === 409 ? "conflict"
        : status === 410 ? "expired" : "invalid"
      throw new PlanningError(kind, status, error?.detail ?? `排期请求失败（${status}）`, error?.code)
    }
    const result = schema.safeParse(data)
    if (!result.success) throw new PlanningError("invalid", status, "排期服务返回的数据不完整")
    return result.data
  }

  const previewPath = (id: string) => `/preview/${encodeURIComponent(id)}`
  return {
    isCurrent,
    base,
    generation,
    getPlan(from: string, to: string, options?: { signal?: AbortSignal }) {
      return send("GET", `/plan?${new URLSearchParams({ from, to })}`, plan, options)
    },
    getPreferences: () => send("GET", "/preferences", versionedPreferences),
    updatePreferences: (body: PlanningPreferences & { expected_version: number }) => send("PUT", "/preferences", versionedPreferences, { body }),
    patchPlanTask: (taskId: string, body: { locked?: boolean; task_date?: string; expected_version: number }) =>
      send("PATCH", `/tasks/${encodeURIComponent(taskId)}`, z.union([z.record(z.string(), z.unknown()), z.undefined()]), { body, resource: true }),
    createPreview: (body: PreviewRequest, key: string) => send("POST", "/preview", preview, { body, key }),
    getPreview: (id: string) => send("GET", previewPath(id), preview, { resource: true }),
    confirmPreview: (id: string, body: { expected_version: number; selected_change_ids?: string[] }, key: string) =>
      send("POST", `${previewPath(id)}/confirm`, confirmation, { body, key, resource: true }),
    rejectPreview: (id: string) => send("POST", `${previewPath(id)}/reject`, rejection, { resource: true }),
    getReminders(params?: { cursor?: string; limit?: number; signal?: AbortSignal }) {
      const query = new URLSearchParams()
      if (params?.cursor) query.set("cursor", params.cursor)
      if (params?.limit != null) query.set("limit", String(params.limit))
      return send("GET", `/reminders${query.size ? `?${query}` : ""}`, reminders, params)
    },
    ackReminder: (id: string, body: { action: "shown" | "dismissed" | "snoozed"; snoozed_until?: string | null }) =>
      send("POST", `/reminders/${encodeURIComponent(id)}/ack`, z.union([z.record(z.string(), z.unknown()), z.undefined()]), { body, resource: true }),
  }
}

export type PlanningApi = ReturnType<typeof createPlanningApi>
