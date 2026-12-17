/** Loopback-only API fixtures for the Vite preview and Playwright. */
import { createServer } from "node:http"
import { randomUUID } from "node:crypto"
import { crc32 } from "node:zlib"

const port = Number(process.env.PORT || 17788)
const modes = new Set(["enabled", "404", "501", "html"])
const defaultMode = process.env.MOCK_PLANNING_MODE || "enabled"
if (!modes.has(defaultMode)) throw new Error(`Unknown MOCK_PLANNING_MODE: ${defaultMode}`)
const tcnModes = new Set(["ready", "empty", "logged_out", "paused", "no_graph", "partial_error", "error"])
const defaultTcnMode = process.env.MOCK_TCN_MODE || "ready"
if (!tcnModes.has(defaultTcnMode)) throw new Error("Unknown MOCK_TCN_MODE")
const today = process.env.MOCK_TODAY || "2026-12-16"
const date = (days) => new Date(Date.parse(today) + days * 86_400_000).toISOString().slice(0, 10)
const now = `${today}T08:00:00+08:00`
const clockStarted = Date.now()
const planningNow = () => Date.parse(now) + Date.now() - clockStarted
const account = "learner@example.test"
const docId = "doc-notes"
const docName = "离散数学学习讲义"
const ok = { ok: true }
const emptyBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXOQAAAAASUVORK5CYII=", "base64")

function readingPdf() {
  const text = "BT /F1 18 Tf 58 760 Td (Discrete Mathematics: Equivalence Relations) Tj ET"
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
  ]
  let pdf = "%PDF-1.4\n"
  const offsets = objects.map((object, index) => {
    const offset = Buffer.byteLength(pdf)
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`
    return String(offset).padStart(10, "0") + " 00000 n \n"
  })
  const xref = Buffer.byteLength(pdf)
  return Buffer.from(`${pdf}xref\n0 6\n0000000000 65535 f \n${offsets.join("")}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`)
}

function zip(entries) {
  const local = []
  const central = []
  let offset = 0
  for (const [filename, contents] of Object.entries(entries)) {
    const name = Buffer.from(filename)
    const data = Buffer.from(contents)
    const checksum = crc32(data)
    const header = Buffer.alloc(30)
    header.writeUInt32LE(0x04034b50, 0)
    header.writeUInt16LE(20, 4)
    header.writeUInt32LE(checksum, 14)
    header.writeUInt32LE(data.length, 18)
    header.writeUInt32LE(data.length, 22)
    header.writeUInt16LE(name.length, 26)
    local.push(header, name, data)
    const directoryEntry = Buffer.alloc(46)
    directoryEntry.writeUInt32LE(0x02014b50, 0)
    directoryEntry.writeUInt16LE(20, 4)
    header.copy(directoryEntry, 6, 4)
    directoryEntry.writeUInt32LE(offset, 42)
    central.push(directoryEntry, name)
    offset += header.length + name.length + data.length
  }
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(central.length / 2, 8)
  end.writeUInt16LE(central.length / 2, 10)
  end.writeUInt32LE(central.reduce((bytes, chunk) => bytes + chunk.length, 0), 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...local, ...central, end])
}

const task = (id, days, title, kind, status = "pending") => ({
  id, goal_id: "goal-1", title, kind, status, task_date: date(days), for_date: date(days),
  description: "留出一小段专注时间，做完就可以收工。", checker: kind,
  estimated_minutes: 20, href: kind === "quiz" ? "/practice" : "/library",
})
const primaryDocument = {
  id: docId, name: docName, type: "pdf", file_type: "pdf", mime_type: "application/pdf", status: "completed",
  ocr_status: "done", collection_id: "collection-1", question_count: 4, page_count: 12,
  word_count: 1800, created_at: now, updated_at: now, zone: "study", size_bytes: 32040,
}
const documents = [primaryDocument, { ...primaryDocument, id: "doc-linear", name: "线性代数复习提纲", question_count: 0 }]
const statuses = ["correct", "wrong", "partial", "unknown"]
const stems = ["集合的交集包含哪些元素？", "怎样判断一个关系是否自反？", "等价关系需要满足哪些条件？", "偏序与全序有什么区别？"]
const questions = stems.map((stem, index) => ({
  id: `q-${index + 1}`, question_id: `q-${index + 1}`, document_id: docId,
  order_index: index, stem, question_type: "single_choice", answered: false,
  options: [{ key: "A", text: "检查定义中的每一个条件" }, { key: "B", text: "只检查一个例子" }],
}))
const grade = (questionId, status, userAnswer) => ({
  question_id: questionId, status, correct_answer: "A", user_answer: userAnswer,
  explanation: "逐条对照定义，再用一个小例子检验。", grade_method: "string",
})
const oldId = "quiz-original"
function makeQuiz(id, title, selected, finished = false) {
  return {
    id, title, status: finished ? "completed" : "active", document_id: docId, document_name: docName,
    total_questions: selected.length, answered_count: finished ? selected.length : 0, progress_index: 0,
    mode: "instant", started_at: now, finished_at: finished ? now : null,
    questions: selected.map((question, index) => ({ ...question, order_index: index, answered: finished })),
    answers: new Map(finished ? selected.map((question, index) => [question.id, grade(question.id, statuses[index], index === 0 ? "A" : "B")]) : []),
  }
}
function freshState() {
  return {
    tcnMode: defaultTcnMode, tcnEnabled: defaultTcnMode !== "paused",
    authenticated: true, planningMode: defaultMode, triggerConflictOnce: false, expirePreviewOnce: false,
    profile: { user_id: 1, nickname: "小竹", role: "学生", onboarding_status: "completed", study_tier: "normal", tina_style: "default" },
    goal: { id: "goal-1", text: "把离散数学的基础概念学扎实", status: "active", valid_until: date(35), attributes: {} },
    pendingSync: 2, documents: structuredClone(documents), jobs: new Map(), uploads: new Map(),
    tasks: [task("task-today", 0, "梳理集合与关系的定义", "learn"),
      { ...task("task-limits", 0, "回补洛必达法则并独立练习", "quiz"), href: "/practice?tab=weak&tag=洛必达法则",
        payload: { source: "tcn_gap", node_id: "higher_math:洛必达法则" } }, task("task-overdue", -1, "补上等价关系练习", "quiz", "expired"),
      task("task-history", -2, "读完集合运算小节", "learn", "completed"), { ...task("task-locked", 2, "复盘三道关系判断题", "quiz"), locked: true },
      task("task-forward", 6, "整理偏序与全序的区别", "learn")],
    version: 1, preferences: { daily_minutes: 30, weekend_enabled: true, weekend_daily_minutes: 30, catchup_weekdays: [4], rest_weekdays: [6], blocked_dates: [], timezone: "Asia/Shanghai" },
    previews: new Map(), receipts: new Map(), reminderDismissed: false, pluginEnabled: false, englishWordbookEnabled: true,
    chats: new Map(), targeted: new Map(), c6Entries: new Map(),
    quiz: new Map([[oldId, makeQuiz(oldId, "离散数学课后练习", questions, true)]]),
    notes: new Map([["note-1", {
      id: "note-1", title: "等价关系的三个条件", content_md: "先检验自反性，再检查对称和传递。",
      note_type: "manual", folder: "离散数学", tags: ["等价关系"], created_at: now, updated_at: now,
    }]]), noteFolders: new Set(["离散数学"]), sequence: 0,
  }
}
let state = freshState()
const nextId = (type) => `${type}-${++state.sequence}`
const englishWordbookId = "english_wordbook"
const englishWordbookName = "英语生词本"
const englishWordbookSkills = [
  { plugin_id: englishWordbookId, plugin_name: englishWordbookName, name: "单词讲解", description: "用例句和词根把一个生词讲透，可顺手加入生词本", icon: "book" },
  { plugin_id: englishWordbookId, plugin_name: englishWordbookName, name: "背单词", description: "用复习会话逐词提问，按你的回答更新下次复习时间", icon: "repeat" },
]
const pluginId = "relation-lab"
const pluginName = "关系练习室"
const pageName = "workspace"
const pluginPage = { name: pageName, title: "关系练习台", nav: "plugins", icon: "book" }
const c6Page = { name: "interactive", title: "关系互动练习", nav: "plugins", icon: "layout" }
const pluginSkills = () => [
  ...(state.englishWordbookEnabled ? englishWordbookSkills : []),
  ...(state.pluginEnabled ? [{ plugin_id: pluginId, plugin_name: pluginName, name: "关系辨析", description: "用一个小例子复习关系的定义。", icon: "book" }] : []),
]
const pluginStatus = () => ({ builtin: [{
  plugin_id: "tcn", name: "可信认知网络", version: "0.3.1", tier: "core", preinstalled: true,
  hide_from_market: true, nav_hidden: true, official: true, source: "builtin", author: "竹生万序",
  enabled: state.tcnEnabled, state: state.tcnEnabled ? "ready" : "disabled", trust: "official",
  routes: state.tcnEnabled ? ["summary", "gaps", "vulnerabilities", "lvr", "graph", "node", "check", "sync-status", "verify"] : [],
  tools: [], prompt: false,
}, {
  plugin_id: englishWordbookId, name: englishWordbookName, description: "生词本与每日复习闭环，提供单词讲解与背单词技能。",
  version: "1.0.0", preinstalled: true, official: true, source: "builtin", author: "竹生万序",
  enabled: state.englishWordbookEnabled, state: state.englishWordbookEnabled ? "ready" : "disabled", trust: "official",
  routes: state.englishWordbookEnabled ? ["/words", "/stats"] : [],
  tools: [], features: ["单词讲解", "背单词"], prompt: true,
}], external: [{
  plugin_id: pluginId, name: pluginName, description: "练习离散数学中的关系与映射。", version: "1.0.0",
  source: "external", author: "竹生万序", enabled: state.pluginEnabled, official: true, trust: "verified",
  state: state.pluginEnabled ? "ready" : "disabled", routes: state.pluginEnabled ? ["/exercise"] : [],
  tools: [], features: ["关系辨析"], prompt: false, host_ui: true, pages: state.pluginEnabled ? [pluginPage, c6Page] : [],
}] })

const routes = []
function route(method, path, handler) {
  const names = [...path.matchAll(/\{(\w+)(?::path)?\}/g)].map((match) => match[1])
  const pattern = path.split(/(\{\w+(?::path)?\})/).map((part) => part.startsWith("{")
    ? (part.endsWith(":path}") ? "(.+)" : "([^/]+)") : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("")
  routes.push({ method, regex: new RegExp(`^${pattern}/?$`), names, handler })
}
const api = (method, path, handler) => route(method, `/api/v1${path}`, typeof handler === "function" ? handler : () => handler)
const get = (path, handler) => api("GET", path, handler)
const post = (path, handler) => api("POST", path, handler)
const response = (status, body, headers = {}) => ({ status, body, headers })
const fail = (status, detail, code) => response(status, { detail, code })
const jsonConflict = () => fail(409, "学习安排有更新，请先看新的预览。", "PLAN_VERSION_CONFLICT")

route("GET", "/health", () => ({ status: "ok", version: "0.4.0" }))
route("POST", "/__mock/config", ({ body }) => {
  if (body.planningMode !== undefined && !modes.has(body.planningMode)) return fail(400, "Unsupported planningMode")
  if (body.reset) state = freshState()
  if (body.planningMode !== undefined) state.planningMode = body.planningMode
  if (typeof body.triggerConflictOnce === "boolean") state.triggerConflictOnce = body.triggerConflictOnce
  if (typeof body.expirePreviewOnce === "boolean") state.expirePreviewOnce = body.expirePreviewOnce
  if (body.seedSecondOverdue && !state.tasks.some(({ id }) => id === "task-overdue-extra")) {
    state.tasks.push(task("task-overdue-extra", -1, "补做映射练习", "quiz", "expired"))
  }
  if (typeof body.authenticated === "boolean") state.authenticated = body.authenticated
  if (typeof body.onboardingCompleted === "boolean") {
    state.profile.onboarding_status = body.onboardingCompleted ? "completed" : "pending"
    if (!body.onboardingCompleted) state.goal = null
  }
  return { planningMode: state.planningMode, triggerConflictOnce: state.triggerConflictOnce, expirePreviewOnce: state.expirePreviewOnce }
})
const authenticated = (req) => state.authenticated || req.headers.cookie?.split(/;\s*/).includes("zhujian_mock=1") === true
const login = ({ body }) => {
  if (state.tcnMode === "logged_out") state.tcnMode = "ready"
  return response(200, { ok: true, username: body.username || account, email: body.username || account },
  { "Set-Cookie": "zhujian_mock=1; Path=/; HttpOnly; SameSite=Lax" })
}
get("/auth/status", ({ req }) => ({ configured: true, authenticated: authenticated(req), username: authenticated(req) ? account : null }))
get("/auth/zhixu/status", ({ req }) => ({ configured: true, base_url: "https://preview.example.test", logged_in: state.tcnMode !== "logged_out" && authenticated(req), email: state.tcnMode !== "logged_out" && authenticated(req) ? account : null }))
for (const path of ["/auth/login", "/auth/setup", "/auth/zhixu/login", "/auth/zhixu/device-session"]) post(path, login)
post("/auth/logout", () => {
  state.authenticated = false
  return response(200, ok, { "Set-Cookie": "zhujian_mock=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax" })
})
get("/auth/me", ({ req }) => authenticated(req) ? { username: account } : fail(401, "请先登录"))
get("/auth/me/points", { balance: 180, available: 180, frozen_amount: 0, display_balance: 180, currency: "credits" })
get("/auth/me/storage", { used_bytes: 32040, limit_bytes: 104857600, plan_name: "竹渐体验" })
get("/me/goal", () => state.goal)
api("PUT", "/me/goal", ({ body }) => (state.goal = { ...state.goal, ...body }))
const profile = () => ({ ...state.profile, goal: state.goal, has_goal: Boolean(state.goal) })
get("/me/profile", profile)
api("PUT", "/me/profile", ({ body }) => { Object.assign(state.profile, body); return profile() })
get("/onboarding/session", () => ({ profile: profile(), messages: [] }))
get("/sync/status", () => ({ pending: state.pendingSync, last_pull_at: now, last_push_at: state.pendingSync ? null : now }))
post("/sync/run", () => {
  const pushed = state.pendingSync
  state.pendingSync = 0
  return { push: { pushed, failed: 0, pending: 0 }, pull: { pulled: 2, failed: 0 } }
})
post("/sync/pull", { pulled: 0, tables: {}, server_time: now })
post("/sync/pull-vectors", { pulled: 0 })
const todaysTasks = () => {
  const tasks = state.tasks.filter((item) => item.for_date === today)
  const pending_count = tasks.filter((item) => item.status === "pending").length
  return { goal: state.goal, tasks, pending_count, day_complete: tasks.length > 0 && !pending_count }
}
get("/tasks/today", todaysTasks)
post("/tasks/today/ensure", todaysTasks)
get("/tasks/history", ({ query }) => {
  const days = Math.min(60, Math.max(1, Number(query.get("days") || 60)))
  return { tasks: state.tasks.filter((item) => item.for_date >= date(1 - days) && item.for_date <= today) }
})
for (const [action, status] of [["restore", "pending"], ["complete", "completed"]]) {
  post(`/tasks/{id}/${action}`, ({ params }) => {
    const item = state.tasks.find(({ id }) => id === params.id)
    if (!item) return fail(404, "找不到这项任务")
    item.status = status
    item.completed_at = status === "completed" ? now : null
    return { task: item, completed_tasks: item.completed_at ? [{ id: item.id, title: item.title }] : null }
  })
}

const tags = ["留出缓冲", "保留学习顺序"]
const reason = "周四有缓冲时间，先保留今天的基础阅读。"
function scheduleDay(day) {
  const weekday = new Date(day).getUTCDay()
  const role = state.preferences.rest_weekdays.includes(weekday) ? "rest" : state.preferences.catchup_weekdays.includes(weekday) ? "catchup" : "study"
  const tasks = state.tasks.filter((item) => item.task_date === day)
  const planned = tasks.reduce((total, item) => total + item.estimated_minutes, 0)
  const budget = role === "rest" ? 0 : [0, 6].includes(weekday) ? state.preferences.weekend_daily_minutes : state.preferences.daily_minutes
  return {
    date: day, day_role: role, budget_minutes: budget, planned_minutes: planned,
    completed_minutes: tasks.filter((item) => item.status === "completed").reduce((total, item) => total + item.estimated_minutes, 0),
    load_state: planned > budget ? "overloaded" : planned >= budget && planned ? "full" : planned ? "balanced" : "light",
    tasks, deferred_out_traces: state.tasks.filter((item) => item.original_date === day).map((item) => ({
      task_id: item.id, title: item.title, original_date: day, moved_to_date: item.task_date,
      defer_reason: item.defer_reason, defer_reason_tags: item.defer_reason_tags, adjustment_source: "ai_reschedule",
    })),
  }
}
const overdue = () => state.tasks.filter((item) => item.task_date < today && item.status === "expired" && !item.locked)
get("/planning/plan", ({ query }) => {
  const from = query.get("from") || date(0)
  const to = query.get("to") || date(13)
  const days = []
  for (let time = Date.parse(from); time <= Date.parse(to) && days.length < 120; time += 86_400_000) {
    days.push(scheduleDay(new Date(time).toISOString().slice(0, 10)))
  }
  return { version: state.version, today, timezone: "Asia/Shanghai", day_boundary_hour: 4, generated_at: now,
    goal: state.goal, stages: [], preferences: state.preferences, pace: { has_warning: false }, overdue_task_count: overdue().length, days }
})
const preferences = () => ({ ...state.preferences, version: state.version })
get("/planning/preferences", preferences)
api("PUT", "/planning/preferences", ({ body }) => {
  const { expected_version, ...values } = body
  if (expected_version !== state.version) return jsonConflict()
  Object.assign(state.preferences, values)
  state.version++
  return preferences()
})
api("PATCH", "/planning/tasks/{id}", ({ params, body }) => {
  if (body.expected_version !== state.version) return jsonConflict()
  const item = state.tasks.find(({ id }) => id === params.id)
  if (!item) return fail(404, "找不到这项任务")
  if (typeof body.locked === "boolean") item.locked = body.locked
  if (body.task_date) item.task_date = body.task_date
  state.version++
  return { ...item, version: state.version }
})
function idempotent(req, pathname, body, apply) {
  const header = req.headers["idempotency-key"]
  if (!header) return fail(400, "Idempotency-Key is required")
  const key = `${pathname}:${header}`
  const encoded = JSON.stringify(body)
  const receipt = state.receipts.get(key)
  if (receipt) return receipt.encoded === encoded ? { ...receipt.value, idempotent_replay: true } : jsonConflict()
  const value = apply()
  if (!value.status || typeof value.status === "string") state.receipts.set(key, { encoded, value: structuredClone(value) })
  return value
}
post("/planning/preview", ({ req, pathname, body }) => idempotent(req, pathname, body, () => {
  if (body.expected_version !== state.version) return jsonConflict()
  const id = nextId("preview")
  const target = body.mode === "move_to_today" ? today : date(1)
  const day = scheduleDay(target)
  const eligible = overdue().filter((item) => !body.task_ids || body.task_ids.includes(item.id))
  const changes = eligible.map((item, index) => ({
    change_id: `${id}-${index}`, task_id: item.id, title: item.title, from_date: item.task_date, to_date: target,
    estimated_minutes: item.estimated_minutes, reason_code: "load_balance", reason_tags: tags, reason,
    load_before: day.planned_minutes, load_after: day.planned_minutes + item.estimated_minutes, budget_minutes: day.budget_minutes,
  }))
  const expires_at = new Date(planningNow() + (state.expirePreviewOnce ? -1000 : 15 * 60_000)).toISOString()
  state.expirePreviewOnce = false
  const value = { id, status: "pending", base_version: state.version, created_at: now, expires_at,
    affected_dates: [...new Set(changes.flatMap((change) => [change.from_date, change.to_date]))],
    summary: `给 ${changes.length} 项练习留出新的学习时间。`, strategy_rationale: "先保留固定任务，再把逾期练习放进宽裕的复习日。", changes, unresolved: [] }
  state.previews.set(id, value)
  return value
}))
get("/planning/preview/{id}", ({ params }) => state.previews.get(params.id) ?? fail(404, "找不到这次预览"))
post("/planning/preview/{id}/confirm", ({ req, pathname, params, body }) => idempotent(req, pathname, body, () => {
  const preview = state.previews.get(params.id)
  if (!preview) return fail(404, "找不到这次预览")
  if (Date.parse(preview.expires_at) <= planningNow()) return fail(410, "这份预览已过期", "PREVIEW_EXPIRED")
  if (state.triggerConflictOnce) {
    state.triggerConflictOnce = false
    state.version++
    return jsonConflict()
  }
  if (preview.status !== "pending" || body.expected_version !== state.version || preview.base_version !== state.version) return jsonConflict()
  const changes = preview.changes.filter((change) => !body.selected_change_ids || body.selected_change_ids.includes(change.change_id))
  for (const change of changes) {
    const item = state.tasks.find(({ id }) => id === change.task_id)
    Object.assign(item, { original_date: item.original_date ?? item.task_date, task_date: change.to_date,
      status: "pending", defer_reason: change.reason, defer_reason_tags: change.reason_tags, adjustment_source: "ai_reschedule" })
  }
  preview.status = "applied"
  return { preview_id: preview.id, status: "applied", version: ++state.version, affected_dates: preview.affected_dates, applied_changes: changes, applied_at: now }
}))
post("/planning/preview/{id}/reject", ({ params }) => {
  const preview = state.previews.get(params.id)
  if (!preview) return fail(404, "找不到这次预览")
  preview.status = "rejected"
  return { preview_id: params.id, status: "rejected", resolved_at: now }
})
const reminders = () => ({ server_now: now, items: state.reminderDismissed || !overdue().length ? [] : [{
  id: "morning-1", kind: "overdue_rollover", due_at: `${today}T07:00:00+08:00`,
  dedupe_key: `rollover-${today}`, task_ids: overdue().map(({ id }) => id), title: "重新安排昨天没做完的练习",
}] })
get("/planning/reminders", reminders)
get("/planning/reminders/pending", reminders)
post("/planning/reminders/{id}/ack", ({ body }) => {
  if (body.action === "dismissed") state.reminderDismissed = true
  return ok
})
get("/chat/sessions", () => ({ sessions: [...state.chats.values()].map(({ id, title }) => ({ id, title, updated_at: now })) }))
get("/chat/history", ({ query }) => ({ messages: state.chats.get(query.get("session_id"))?.messages ?? [] }))
api("DELETE", "/chat/sessions/{id}", ({ params }) => ({ deleted: state.chats.delete(params.id) }))
post("/chat/sessions/{id}/quiz-context", ok)
post("/chat/sessions/{id}/study-context", ok)
const activeStreams = new Map()
post("/chat/sessions/{id}/stop", ({ params }) => { activeStreams.get(params.id)?.(); return ok })
async function chat({ body, res }) {
  if (body.skills?.some((skill) => !pluginSkills().some((available) => available.plugin_id === skill.plugin_id && available.name === skill.name))) {
    return fail(403, "这个技能暂时不可用", "PLUGIN_SKILL_DENIED")
  }
  const id = body.session_id || nextId("chat")
  const session = state.chats.get(id) ?? { id, title: body.content?.slice(0, 32) || "和 Tina 聊聊", messages: [] }
  const segments = ["我们先看定义，再用一个小例子一起想。", "你愿意先说说这个关系需要检查哪几个条件吗？"]
  const assistantId = nextId("message")
  state.chats.set(id, session)
  session.messages.push({ id: nextId("message"), role: "user", content: body.content, created_at: now })
  const save = (content) => session.messages.push({ id: assistantId, role: "assistant", content, created_at: now })
  if (!body.stream) {
    const content = segments.join("")
    save(content)
    return { content, session_id: id, message_id: assistantId }
  }
  res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" })
  const frame = (value) => res.write(`data: ${JSON.stringify(value)}\n\n`)
  frame({ session_id: id })
  frame({ content: segments[0] })
  let timer
  const stop = () => {
    clearTimeout(timer)
    activeStreams.delete(id)
    if (!res.destroyed && !res.writableEnded) res.end("data: [DONE]\n\n")
  }
  activeStreams.set(id, stop)
  res.once("close", stop)
  timer = setTimeout(() => {
    frame({ content: segments[1] })
    save(segments.join(""))
    frame({ event: "assistant_saved", message_id: assistantId })
    stop()
  }, 40)
}
post("/chat", chat)
post("/companion/chat", chat)
post("/tutor/sessions", ({ body }) => ({ ...body, id: nextId("tutor"), messages: [] }))
get("/tutor/sessions/{id}", ({ params }) => ({ id: params.id, messages: [] }))
post("/tutor/sessions/{id}/messages", chat)
get("/companion/sessions/{id}", { messages: [] })
get("/kb/collections", () => ({ collections: [{ id: "collection-1", name: "我的资料", is_default: true, document_count: state.documents.length }] }))
get("/kb/groups", { groups: [], total: 0 })
get("/kb/config", { configured: true })
get("/kb/documents", ({ query }) => {
  const page = Number(query.get("page") || 1)
  const limit = Number(query.get("limit") || 20)
  return { documents: state.documents.slice((page - 1) * limit, page * limit), total: state.documents.length, page, limit }
})
function startUpload(name) {
  const id = nextId("doc")
  const document = { ...documents[0], id, name, question_count: 0, status: "processing", ocr_status: "processing", dify_batch_id: id }
  state.documents.push(document)
  state.uploads.set(id, { document, polls: 0 })
  return { document_id: id, batch_id: id, file_name: name, status: "processing", ocr_status: "processing" }
}
function advanceUpload(upload) {
  if (++upload.polls >= 2) Object.assign(upload.document, { status: "completed", ocr_status: "done", ocr_using_mineru: false })
  return upload.document
}
post("/kb/upload", ({ raw }) => startUpload(raw.toString().match(/filename="([^"]+)"/i)?.[1] ?? "补充练习.pdf"))
post("/kb/import", () => {
  const upload = startUpload("复习资料包.pdf")
  const job_id = nextId("job")
  state.jobs.set(job_id, upload.document_id)
  return { job_id, status: "pending" }
})
get("/jobs/{id}", ({ params }) => {
  const upload = state.uploads.get(state.jobs.get(params.id))
  if (!upload) return fail(404, "找不到这个识别作业")
  const document = advanceUpload(upload)
  const done = document.status === "completed"
  return { id: params.id, kind: "import", status: done ? "done" : "processing", progress: done ? 100 : 45,
    message: done ? "资料识别完成" : "正在识别讲义", result: done ? { document_id: document.id, name: document.name } : null }
})
get("/kb/tasks/active", () => ({ tasks: [...state.uploads.values()].filter(({ document }) => document.status === "processing")
  .map(({ document, polls }) => ({ document_id: document.id, batch_id: document.id, file_name: document.name, status: document.status, progress: polls ? 45 : 10 })) }))
get("/kb/documents/{id}/status", ({ params }) => {
  const upload = state.uploads.get(params.id)
  const document = upload ? advanceUpload(upload) : state.documents.find(({ id }) => id === params.id)
  return document ? { ...document, ready: document.status === "completed", ocr_processed: document.ocr_status === "done" } : fail(404, "找不到这份资料")
})
post("/kb/documents/{id}/reparse", ({ params, query }) => {
  const document = state.documents.find(({ id }) => id === params.id)
  if (!document) return fail(404, "找不到这份资料")
  Object.assign(document, { status: "processing", ocr_status: "processing", ocr_using_mineru: query.get("force") === "true" })
  state.uploads.set(document.id, { document, polls: 0 })
  return { id: document.id, document_id: document.id, batch_id: document.id, file_name: document.name,
    collection_id: document.collection_id, status: document.status, ocr_status: document.ocr_status, message: "已触发重新解析" }
})
get("/kb/documents/{id}/export", ({ params, query }) => {
  const document = state.documents.find(({ id }) => id === params.id)
  if (!document) return fail(404, "找不到这份资料")
  const include_original = query.get("include_original") === "true"
  const items = questions.filter(({ document_id }) => document_id === document.id)
    .map((item) => ({ ...item, answer: "A", page_number: 1, tags: ["等价关系"] }))
  return response(200, zip({
    "meta.json": JSON.stringify({ version: 2, display_name: document.name, file_type: document.file_type, page_count: 1,
      is_scanned_pdf: false, include_original, question_count: items.length }),
    "manifest.json": JSON.stringify({ version: 1, total_pages: 1, pages_dir: "pages" }),
    "pages/page_001.md": document.name,
    "questions.json": JSON.stringify(items),
    ...(include_original ? { "original.pdf": readingPdf() } : {}),
  }), { "Content-Type": "application/zip", "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(`${document.name}-书本包.zip`)}` })
})
const learningPath = ({ params }) => ({ document_id: params.id, status: "generated", chapters: [
  { id: "chapter-1", title: "集合与关系", order: 1, key_points: ["集合运算", "等价关系", "偏序与全序"] },
  { id: "chapter-2", title: "函数与映射", order: 2, key_points: ["单射", "满射"] },
] })
get("/kb/documents/{id}/learning-path", learningPath)
post("/kb/documents/{id}/learning-path", learningPath)
get("/kb/documents/{id}/content", ({ params }) => ({
  file_name: state.documents.find(({ id }) => params.id === id)?.name,
  content: "# 集合与关系\n\n从自反、对称、传递三个条件开始。", total: 1, segments: [],
}))
get("/kb/documents/{id}/pages", { total: 1, pages: [{ page_number: 1, content: "集合与关系" }] })
get("/kb/documents/{id}/file", () => response(200, readingPdf(), { "Content-Type": "application/pdf" }))
get("/kb/documents/{id}/thumbnail", () => response(200, emptyBytes, { "Content-Type": "image/png" }))
get("/kb/documents/{id}/images/{name}", () => response(200, emptyBytes, { "Content-Type": "image/png" }))
get("/storage/items", { items: [] })
get("/uploads/stats", { count: 0, bytes: 0 })
get("/questions/jobs", { jobs: [] })
get("/questions", { questions, total: questions.length })
get("/exam-papers", { papers: [], total: 0 })
get("/study-plans", { plans: [] })

const quizOut = ({ answers, ...session }) => ({ ...session, answered_count: answers.size })
const quizSummary = (quiz) => {
  const { questions: _questions, ...summary } = quizOut(quiz)
  return summary
}
const quizRoute = (handler) => (request) => {
  const session = state.quiz.get(request.params.id)
  return session ? handler(session, request) : fail(404, "找不到这场练习")
}
const targetedOut = ({ session, ...details }) => ({ ...details, session: quizOut(session) })
post("/training/targeted/start", ({ body }) => {
  const report_id = body.report_id ?? null
  if (!body.force_new) {
    const existing = [...state.targeted.values()].reverse().find((entry) => entry.report_id === report_id && entry.session.status === "active")
    if (existing) return targetedOut(existing)
  }
  const selected = questions.slice(1)
  const session = makeQuiz(nextId("targeted"), "等价关系薄弱专项", selected)
  state.quiz.set(session.id, session)
  const entry = { session, report_id, question_ids: selected.map(({ id }) => id),
    weak_tags: [{ tag: "等价关系", wrong_count: 1, correct_count: 1, accuracy_rate: 0.25 }],
    rationale: "优先复练错答和没有把握的题目。", agent_session_id: null }
  state.targeted.set(session.id, entry)
  return targetedOut(entry)
})
get("/training/targeted/sessions/{id}", ({ params }) => {
  const entry = state.targeted.get(params.id)
  return entry ? targetedOut(entry) : fail(404, "找不到这场专项训练")
})
get("/training/targeted/reports/{id}/active-session", ({ params }) => {
  const entry = [...state.targeted.values()].reverse().find(({ report_id, session }) => report_id === params.id && session.status === "active")
  return entry ? { session_id: entry.session.id, report_id: entry.report_id, status: entry.session.status,
    agent_session_id: entry.agent_session_id, answered_count: entry.session.answers.size, total_questions: entry.session.total_questions } : null
})
post("/quiz/sessions", ({ body }) => {
  const requested = body.question_ids ?? (body.filter === "wrong" ? questions.slice(1).map(({ id }) => id) : questions.map(({ id }) => id))
  const selected = requested.map((id) => questions.find((question) => question.id === id)).filter(Boolean).slice(0, body.count ?? requested.length)
  if (!selected.length) return fail(422, "没有符合条件的题目")
  const session = makeQuiz(nextId("quiz"), body.title || "关系复习", selected)
  state.quiz.set(session.id, session)
  return quizOut(session)
})
get("/quiz/session-history", () => ({ sessions: [...state.quiz.values()].reverse().map(quizSummary) }))
get("/quiz/active-sessions", () => ({ sessions: [...state.quiz.values()].filter(({ status }) => status === "active").map(quizOut) }))
get("/quiz/sessions/recent/by-document/{document}", () => [...state.quiz.values()].reverse().find((quiz) => quiz.status === "active")?.id
  ? quizOut([...state.quiz.values()].reverse().find((quiz) => quiz.status === "active")) : null)
get("/quiz/sessions/{id}", quizRoute(quizOut))
get("/quiz/sessions/{id}/results", quizRoute((quiz) => ({
  session_id: quiz.id, status: quiz.status, total_questions: quiz.total_questions, answered_count: quiz.answers.size,
  unanswered_count: quiz.total_questions - quiz.answers.size, total_time_spent_seconds: 120,
  ...Object.fromEntries(statuses.map((status) => [`${status}_count`, [...quiz.answers.values()].filter((item) => item.status === status).length])),
  items: quiz.questions.filter((question) => quiz.answers.has(question.id)).map((question) => ({ ...quiz.answers.get(question.id), stem: question.stem })),
})))
const gradeBody = (body) => grade(body.question_id, body.status === "unknown" ? "unknown" : body.user_answer === "A" ? "correct" : "wrong", body.user_answer)
post("/quiz/grade", ({ body }) => gradeBody(body))
post("/quiz/sessions/{id}/answers", quizRoute((quiz, { body }) => {
  const question = quiz.questions.find(({ id }) => id === body.question_id)
  if (!question) return fail(422, "这道题不在本场练习里")
  const result = gradeBody(body)
  quiz.answers.set(question.id, result)
  question.answered = true
  return result
}))
post("/quiz/sessions/{id}/progress", quizRoute((quiz, { body }) => { quiz.progress_index = body.index; return ok }))
post("/quiz/sessions/{id}/grade-all", quizRoute((quiz) => ({ graded: quiz.answers.size, total: quiz.total_questions })))
post("/quiz/sessions/{id}/complete", quizRoute((quiz) => { quiz.status = "completed"; quiz.finished_at = now; return quizOut(quiz) }))
get("/quiz/questions/{id}/notes", { notes: [] })
get("/analytics/stats", {
  documents: { total: 1, indexed: 1, processing: 0, failed: 0, study_zone: 1, with_questions: 1 },
  questions: { total: 4, answered: 4, correct: 1, wrong: 1, unknown: 1, partial: 1, accuracy_rate: 0.25 },
  document_progress: [{ document_id: docId, document_name: docName, question_total: 4,
    answered_count: 4, correct_count: 1, wrong_count: 1, unknown_count: 1, accuracy_rate: 0.25 }],
  recent_answers: [], recent_sessions: [],
})
get("/analytics/tag-stats", { by_tag: [{ tag: "等价关系", question_type: "single_choice", correct_count: 1, wrong_count: 1, unknown_count: 1, total_attempts: 4, accuracy_rate: 0.25 }], by_question_type: [] })
get("/analytics/activity", { today_active_seconds: 660, total_active_seconds: 4200, today_quiz_seconds: 120, total_quiz_seconds: 880, due_review_count: 3, unorganized_doc_count: 0 })
post("/analytics/activity", ok)
get("/analytics/streak", { active_days: 4, current_streak: 2, best_streak: 2, heatmap: Array.from({ length: 4 }, (_, index) => ({ date: date(-index), seconds: 660 - index * 120 })) })
get("/achievements", { achievements: [], newly_unlocked: [] })
get("/reports", { reports: [], total: 0 })
get("/reports/latest", () => null)
get("/dashboard/suggestions", { suggestions: [] })
const notes = () => [...state.notes.values()]
const noteList = (rows) => ({ notes: rows, total: rows.length })
get("/notes/folders", () => ({ folders: [...state.noteFolders].map((name) => ({ name, count: notes().filter((note) => note.folder === name).length })) }))
post("/notes/folders", ({ body }) => { state.noteFolders.add(body.name); return { name: body.name } })
get("/notes", ({ query }) => noteList(notes().filter((note) => ["document_id", "note_type", "folder"]
  .every((key) => !query.has(key) || query.get(key) === note[key])).slice(0, Number(query.get("limit") || 100))))
function saveNote(body, noteType) {
  const note = { ...body, note_type: noteType, id: nextId("note"), created_at: now, updated_at: now }
  if (note.folder) state.noteFolders.add(note.folder)
  state.notes.set(note.id, note)
  return note
}
post("/notes", ({ body }) => saveNote(body, "manual"))
post("/notes/tips", ({ body }) => saveNote(body, "tip"))
get("/notes/tips/{id}", ({ params }) => noteList(notes().filter((note) => note.note_type === "tip" && note.document_id === params.id)))
get("/notes/tip-tags", () => ({ tags: [...new Set(notes().filter((note) => note.note_type === "tip").flatMap((note) => note.tags ?? []))] }))
get("/notes/{id}", ({ params }) => state.notes.get(params.id) ?? fail(404, "找不到这条笔记"))
api("PATCH", "/notes/{id}", ({ params, body }) => {
  const note = state.notes.get(params.id)
  if (!note) return fail(404, "找不到这条笔记")
  if (body.folder) state.noteFolders.add(body.folder)
  return Object.assign(note, body, { updated_at: now })
})
api("DELETE", "/notes/{id}", ({ params }) => ({ ok: state.notes.delete(params.id) }))
get("/system/mineru", { mode: "cloud", available: true, installed: false, api_token: "", api_base: "", model_version: "pipeline", pdf_parse_policy: "smart" })
get("/system/ocr", { available: true, mineru: { available: true } })
get("/system/llm", { provider: "zhixu", api_key: "", base_url: "", model: "", configured: true })
// Diagnosis fixtures use the same node IDs for lists, edges, evidence and today's task.
const subjects = { higher_math: "高等数学", discrete_math: "离散数学" }
function fixtureGraph(domain, rows, focus) {
  const id = (name) => domain + ":" + name
  const nodes = rows.map(([name, score, before, correct = 0, wrong = 0, unknown = 0, familiar = false]) => {
    const mastery = state.tcnMode === "empty" ? null : score
    const visited = mastery !== null
    const status = !visited ? "unseen" : familiar ? "familiar" : mastery >= 0.7 ? "mastered" : mastery < 0.6 ? "risk" : "verify"
    return { id: id(name), name, mastery, visited, status, confidence: visited ? 0.76 : 0,
      attempts: visited ? correct + wrong + unknown : 0,
      correct: visited ? correct : 0, wrong: visited ? wrong : 0, unknown: visited ? unknown : 0 }
  })
  const edges = rows.flatMap(([name, , before]) => before.map((pre) => ({ source: id(pre), target: id(name) })))
  const next = nodes.find(n => n.name === focus)
  return { domain, domain_label: subjects[domain], updated_at: now, nodes, edges,
    next_nodes: next.visited ? [{ id: next.id, name: next.name, mastery: next.mastery, reason: "先补基础再复测", kind: "prereq" }] : [] }
}
function graphs() {
  return [
    fixtureGraph("higher_math", [
      ["极限概念", 0.85, [], 6, 1],
      ["导数概念", 0.82, [], 5, 1],
      ["无穷小量", 0.65, [], 2, 1],
      ["数列收敛", 0.47, [], 1, 2, 1],
      ["函数的连续性", 0.74, [], 4, 1],
      ["单侧极限", null, []],
      ["初等函数", 0.91, [], 7, 0],
      ["洛必达法则", 0.38, ["极限概念", "导数概念"], 1, 3],
      ["夹逼准则", 0.42, ["极限概念", "数列收敛"], 2, 4],
      ["等价无穷小替换", 0.51, ["无穷小量"], 2, 2, 1],
      ["微分中值定理", 0.82, ["洛必达法则", "导数概念"], 5, 1, 0, true],
      ["泰勒公式", 0.77, ["洛必达法则"], 4, 1, 0, true],
      ["0/0型不定式极限", 0.62, ["洛必达法则"], 1, 1],
      ["泰勒展开的余项估计与近似计算", null, ["泰勒公式"]],
      ["多元函数的局部线性近似", null, ["泰勒展开的余项估计与近似计算"]],
      ["隐函数的高阶展开", null, ["多元函数的局部线性近似"]],
    ], "洛必达法则"),
    fixtureGraph("discrete_math", [
      ["命题与联结词", 0.49, [], 2, 3],
      ["集合运算", 0.86, [], 6, 1],
      ["谓词逻辑", 0.83, ["命题与联结词"], 5, 1, 0, true],
      ["二元关系", 0.57, ["集合运算"], 2, 2],
      ["等价关系", 0.63, ["二元关系"], 1, 1, 1],
      ["等价类与集合划分", null, ["等价关系"]],
    ], "命题与联结词"),
  ]
}
function detailFor(id) {
  const g = graphs().find(g => g.nodes.some(n => n.id === id))
  if (!g) return null
  const n = g.nodes.find(n => n.id === id)
  const matched = n.name === "0/0型不定式极限" || !n.visited ? 0 : 6
  const related = (a, b) => g.edges.filter(e => e[a] === id).map(e => g.nodes.find(item => item.id === e[b]))
  return { ...n, domain: g.domain, domain_label: g.domain_label, matched_question_count: matched,
    matched_tags: matched ? [n.name] : [], prerequisites: related("target", "source"), dependents: related("source", "target"),
    local_evidence: { correct: n.correct, wrong: n.wrong, unknown: n.unknown, last_answered_at: n.visited ? now : undefined } }
}
function tcnSync({ query }) {
  const empty = state.tcnMode === "empty"
  return { logged_in: state.tcnMode !== "logged_out", service_ok: state.tcnMode !== "error",
    mode: !state.tcnEnabled ? "paused" : state.tcnMode === "error" ? "offline" : "ok",
    updated_at: now, last_synced_at: empty ? null : now, queued: 0, synced: empty ? 0 : 86,
    skipped_no_node: empty ? 0 : 11, skipped_unsupported_domain: 0, failed: 0,
    session_result: query.has("session_id") ? { status: empty ? "skipped" : "synced", skipped_count: empty ? 4 : 0,
      updated_nodes: empty ? [] : ["等价关系", "二元关系"].map(name => ({ id: "discrete_math:" + name, name })) } : undefined }
}
get("/plugins/tcn/sync-status", tcnSync)
post("/plugins/tcn/check", ctx => ({ ...tcnSync(ctx), covered_domains: Object.keys(subjects) }))
get("/plugins/tcn/summary", () => {
  const empty = state.tcnMode === "empty"
  return { overall_mastery: empty ? null : 0.647, global_lvr: empty ? 0 : 0.075, lvr_level: empty ? "none" : "medium",
    total_steps: empty ? 0 : 86, updated_at: now, last_active_node: empty ? undefined : "higher_math:洛必达法则",
    domain_summary: graphs().map(g => {
      const visited = g.nodes.filter(n => n.visited)
      return { domain: g.domain, domain_label: g.domain_label, user_related: true, node_count: g.nodes.length,
        visited_count: visited.length, mastery_avg: visited.length ? visited.reduce((sum, n) => sum + n.mastery, 0) / visited.length : null }
    }) }
})
get("/plugins/tcn/graph", ({ query }) => {
  if (state.tcnMode === "no_graph") return fail(404, "完整图谱暂未上线")
  const graph = graphs().find(g => g.domain === query.get("domain"))
  if (!graph) return fail(404, "未找到该学科")
  if (query.get("only_visited") === "1") {
    graph.nodes = graph.nodes.filter(n => n.visited)
    const ids = new Set(graph.nodes.map(n => n.id))
    graph.edges = graph.edges.filter(e => ids.has(e.source) && ids.has(e.target))
  }
  return graph
})
get("/plugins/tcn/node", ({ query }) => state.tcnMode === "no_graph" ? fail(501, "请使用本地证据") :
  detailFor(query.get("node_id")) ?? fail(404, "未找到知识点"))
for (const kind of ["gaps", "vulnerabilities", "lvr"]) {
  get("/plugins/tcn/" + kind, ({ query }) => {
    if (kind === "vulnerabilities" && state.tcnMode === "partial_error") return fail(503, "暂时取不到复测明细")
    const items = []
    for (const g of graphs()) {
      if (query.get("domain") && query.get("domain") !== g.domain) continue
      for (const n of g.nodes.filter(n => n.visited)) {
        const { prerequisites, dependents } = detailFor(n.id)
        const base = { domain: g.domain, node_id: n.id, name: n.name, mastery: n.mastery, visited: true }
        if (kind === "gaps" && n.mastery < Number(query.get("threshold") || 0.6)) {
          items.push({ ...base, child_count: dependents.length, prereq_ids: prerequisites.map(p => p.id) })
        }
        if (n.status !== "familiar") continue
        const weak = prerequisites.filter(p => p.status === "risk")
        if (kind === "vulnerabilities") items.push({ ...base, vulnerability_score: 0.62,
          weak_prereqs: weak.map(p => ({ node_id: p.id, name: p.name, mastery: p.mastery })) })
        if (kind === "lvr") for (const p of weak) items.push({ domain: g.domain, parent_id: p.id,
          parent_name: p.name, parent_mastery: p.mastery, child_id: n.id, child_name: n.name,
          child_mastery: n.mastery, gap: Number((n.mastery - p.mastery).toFixed(2)) })
      }
    }
    return { total: items.length, items: items.slice(0, Number(query.get("limit") || 50)),
      ...(kind === "lvr" ? { global_lvr: items.length ? 0.075 : 0, lvr_level: items.length ? "medium" : "none" } : {}) }
  })
}
post("/plugins/tcn/verify", ({ body }) => {
  const node = detailFor(body.node_id)
  if (!node || body.evidence_type !== "tina_check" || !["pass", "fail", "uncertain"].includes(body.outcome)) return fail(422, "核验信息不完整")
  return { ok: true, node_id: node.id, status: node.status, mastery: node.mastery, updated_at: now }
})
api("PUT", "/system/plugins/tcn", ({ body }) => {
  if (typeof body.enabled !== "boolean") return fail(422, "请指定启停状态")
  state.tcnEnabled = body.enabled
  if (body.enabled && state.tcnMode === "paused") state.tcnMode = "ready"
  return pluginStatus()
})
api("DELETE", "/system/plugins/tcn", () => fail(400, "核心能力不可卸载，可在设置中暂停"))
get("/system/plugins/market", { configured: true, plugins: [] })
get("/system/plugins", pluginStatus)
get(`/system/plugins/${pluginId}/logs`, { plugin_id: pluginId, lines: [] })
api("PUT", `/system/plugins/${englishWordbookId}`, ({ body }) => { state.englishWordbookEnabled = Boolean(body.enabled); return pluginStatus() })
api("PUT", `/system/plugins/${pluginId}`, ({ body }) => { state.pluginEnabled = Boolean(body.enabled); return pluginStatus() })
post("/system/plugins/reload", pluginStatus)
post("/system/plugins/data/sync", { synced: 1 })
get("/plugins-ui/skills", () => ({ skills: pluginSkills() }))
get("/plugins-ui/extensions/{slot}", { extensions: [] })
const pageEntry = () => ({ ...pluginPage, plugin_id: pluginId, plugin_name: pluginName, host_ui: true,
  layout: { type: "card", text: "用一个例子理解等价关系。", children: [
    { type: "form", fields: [{ name: "example", type: "text", label: "关系例子", required: true }], submit: { route: "/exercise", label: "保存例子", method: "POST" } },
    { type: "button", label: "查看关系提示", action: { type: "route", path: `/api/v1/plugins/${pluginId}/exercise`, method: "GET" } },
  ] } })
const c6PageEntry = () => ({ ...c6Page, plugin_id: pluginId, plugin_name: pluginName, host_ui: true,
  layout: { type: "c6", bundle: "interactive", title: c6Page.title, height: 260 } })
get("/plugins-ui/pages", () => ({ pages: state.pluginEnabled ? [pageEntry(), c6PageEntry()] : [] }))
get(`/plugins-ui/pages/${pluginId}/${pageName}`, () => state.pluginEnabled ? pageEntry() : fail(404, "插件尚未启用"))
get(`/plugins-ui/pages/${pluginId}/${c6Page.name}`, () => state.pluginEnabled ? c6PageEntry() : fail(404, "插件尚未启用"))
post(`/plugins-ui/c6/${pluginId}/index`, ({ query }) => {
  if (!state.pluginEnabled || query.get("page") !== c6Page.name) return fail(404, "插件界面不可用")
  const token = nextId("asset")
  const expires_at = Math.floor(Date.now() / 1000) + 600
  state.c6Entries.set(token, expires_at)
  return { plugin_id: pluginId, page: c6Page.name, bundle: "interactive", title: c6Page.title, height: 260,
    url: `/api/v1/plugins-ui/c6/${pluginId}/${token}/index.html`, token, expires_at,
    rpc_token: nextId("rpc"), rpc_expires_at: expires_at, sid: query.get("sid") || randomUUID() }
})
get(`/plugins-ui/c6/${pluginId}/{token}/{path:path}`, ({ params }) => {
  if (!state.pluginEnabled || !state.c6Entries.has(params.token)) return fail(404, "插件资源不可用")
  if (state.c6Entries.get(params.token) <= Date.now() / 1000) return fail(410, "插件资源链接已过期")
  if (params.path !== "index.html") return fail(404, "找不到插件资源")
  return response(200, `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>关系互动练习</title>
    <h1>关系互动练习已就绪</h1><script>
    addEventListener('message', ({ source, data }) => {
      if (source === parent && data?.type === 'c6.init') parent.postMessage({ type: 'c6.ready', height: 260 }, '*')
    });</script></html>`, { "Content-Type": "text/html; charset=utf-8" })
})
get(`/plugins/${pluginId}/exercise`, { items: [{ title: "关系与映射", value: "检查自反性" }] })
post(`/plugins/${pluginId}/exercise`, ({ body }) => ({ ok: true, message: `已记下：${body.example ?? "你的例子"}` }))

function send(res, value) {
  const { status, headers, body } = typeof value?.status === "number" && "body" in value ? value : response(200, value)
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", ...headers })
  res.end(Buffer.isBuffer(body) || headers["Content-Type"]?.startsWith("text/") ? body : JSON.stringify(body ?? null))
}

const server = createServer(async (req, res) => {
  const origin = req.headers.origin
  if (origin) res.setHeader("Access-Control-Allow-Origin", origin)
  res.setHeader("Vary", "Origin")
  res.setHeader("Cache-Control", "no-store")
  res.setHeader("Access-Control-Allow-Credentials", "true")
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Idempotency-Key, Accept")
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
  if (req.method === "OPTIONS") { res.writeHead(204).end(); return }
  try {
    const { pathname, searchParams: query } = new URL(req.url, `http://127.0.0.1:${port}`)
    const mode = query.get("tcn_mode") ?? (pathname === "/health" && req.headers.referer
      ? new URL(req.headers.referer).searchParams.get("tcn_mode") : null)
    if (mode !== null) {
      if (!tcnModes.has(mode)) return send(res, fail(400, "Unknown tcn_mode"))
      state.tcnMode = mode
      state.tcnEnabled = mode !== "paused"
    }
    if (pathname.startsWith("/api/v1/plugins/tcn/") && !["check", "sync-status"].includes(pathname.split("/").at(-1))) {
      if (!state.tcnEnabled) return send(res, fail(404, "智能诊断已暂停"))
      if (state.tcnMode === "logged_out") return send(res, fail(401, "请登录账号"))
      if (state.tcnMode === "error") return send(res, fail(503, "诊断服务暂不可用"))
    }
    if (pathname.startsWith("/api/v1/planning/") && state.planningMode !== "enabled") {
      send(res, state.planningMode === "html"
        ? response(200, "<!doctype html><html><body>竹渐</body></html>", { "Content-Type": "text/html; charset=utf-8" })
        : fail(Number(state.planningMode), "动态排期服务暂未上线"))
      return
    }
    for (const { method, regex, names, handler } of routes) {
      if (method !== req.method) continue
      const match = regex.exec(pathname)
      if (!match) continue
      const data = []
      for await (const chunk of req) data.push(chunk)
      const raw = Buffer.concat(data)
      let body = {}
      if (raw.length && req.headers["content-type"]?.includes("application/json")) {
        try { body = JSON.parse(raw.toString()) } catch { send(res, fail(400, "Invalid JSON")); return }
      }
      const params = Object.fromEntries(names.map((name, index) => [name, decodeURIComponent(match[index + 1])]))
      const result = await handler({ req, res, pathname, query, raw, body, params })
      if (!res.headersSent) send(res, result)
      return
    }
    send(res, fail(404, `Unmapped mock route: ${req.method} ${pathname}`))
  } catch (error) {
    console.error(error)
    if (!res.headersSent) send(res, fail(500, "Mock handler failed"))
    else res.end()
  }
})
server.listen(port, "127.0.0.1", () => console.log(`Mock preview listening on http://127.0.0.1:${port} (${defaultMode})`))
