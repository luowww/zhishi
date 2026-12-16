import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { resetPlanningCapability } from "@/lib/planningApi"
import { CalendarPage } from "./CalendarPage"
import { shift } from "./calendarModel"

const tina = vi.hoisted(() => ({ openTinaWithPrompt: vi.fn(), setTinaContextLabel: vi.fn() }))
vi.mock("@/context/AuthContext", () => ({ useAuth: () => ({ authPhase: "authed", username: "calendar-account", user: {} }) }))
vi.mock("@/context/UIContext", () => ({ useUI: () => tina }))
vi.mock("@/components/layout/AppShell", () => ({ AppShell: ({ children }: { children: React.ReactNode }) => children }))

const fetchMock = vi.fn<typeof fetch>()
const today = "2026-12-16"
const yesterday = shift(today, -1)
const tomorrow = shift(today, 1)
const preferences = { version: 12, daily_minutes: 60, weekend_enabled: true, weekend_daily_minutes: 90, catchup_weekdays: [6], rest_weekdays: [0], blocked_dates: [], timezone: "Asia/Shanghai" }
const days = Array.from({ length: 14 }, (_, index) => {
  const date = shift(today, index)
  return { date, day_role: "normal", load_state: "balanced", budget_minutes: 60, planned_minutes: 20, tasks: [
    { id: `task-${index}`, title: `复习任务 ${index}`, kind: "quiz", task_date: date, status: "pending", estimated_minutes: 20, locked: false,
      ...(index === 0 ? { original_date: yesterday, adjustment_source: "ai_balance", defer_reason: "今天更宽裕", defer_reason_tags: ["负荷最轻"] } : {}) },
  ] }
})
const traceDay = { date: yesterday, deferred_out_traces: [{ task_id: "task-0", title: "复习任务 0", original_date: yesterday,
  moved_to_date: today, defer_reason: "今天更宽裕", defer_reason_tags: ["负荷最轻"] }] }
const expired = { id: "expired", title: "复习历史错题", for_date: yesterday, kind: "quiz", status: "expired" }
function LocationControls() {
  const location = useLocation()
  const navigate = useNavigate()
  return <><output aria-label="URL">{location.pathname}{location.search}</output>
    <button onClick={() => navigate(-1)}>后退</button><button onClick={() => navigate(1)}>前进</button></>
}
function open(path = "/calendar") {
  return render(<MemoryRouter initialEntries={[path]}><CalendarPage /><LocationControls /></MemoryRouter>)
}

beforeEach(() => {
  vi.setSystemTime(new Date("2026-12-16T10:00:00+08:00"))
  resetPlanningCapability()
  vi.clearAllMocks()
  let locked = false
  vi.stubGlobal("fetch", fetchMock.mockImplementation(async (input, request) => {
    const url = String(input)
    if (url.includes("/planning/plan?")) return Response.json({ version: locked ? 13 : 12, today, timezone: "Asia/Shanghai", day_boundary_hour: 4,
      pace: { has_warning: true, days_remaining: 14, required_daily_minutes: 75 }, preferences, days: [traceDay,
        ...days.map((day, index) => index === 0 ? { ...day, tasks: [{ ...day.tasks[0], locked }] } : day)] })
    if (url.endsWith("/planning/preferences")) return Response.json(preferences)
    if (url.endsWith("/planning/tasks/task-0")) { locked = Boolean(JSON.parse(String(request?.body)).locked); return new Response(null, { status: 204 }) }
    if (url.endsWith("/tasks/expired/restore")) return Response.json({ task: { ...expired, status: "pending" } })
    if (url.includes("/tasks/history")) return Response.json({ tasks: [expired] })
    return Response.json({ tasks: [], pending_count: 0 })
  }))
})
afterEach(() => { cleanup(); fetchMock.mockReset(); vi.unstubAllGlobals(); vi.useRealTimers() })

it("splits the calendar only when its own container has room for both panes", async () => {
  open()
  await screen.findByRole("link", { name: "复习任务 0" })
  const layout = screen.getByLabelText("学习日历").parentElement
  expect(layout).toHaveClass("study-calendar-layout")
  expect(layout?.parentElement).toHaveClass("study-calendar")
  expect(layout).toContainElement(screen.getByLabelText("当天学习任务"))
  // Vitest disables CSS transforms, so read the authored container query directly.
  const fsModule = "node:fs"
  const { readFileSync } = await import(/* @vite-ignore */ fsModule)
  const calendarCss = readFileSync("src/features/calendar/calendar.css", "utf8")
  expect(calendarCss).toMatch(/\.study-calendar\s*\{\s*container-type: inline-size/)
  expect(calendarCss).toMatch(/@container \(min-width: 760px\)\s*\{\s*\.study-calendar-layout\s*\{[^}]*grid-template-columns: 360px minmax\(0, 1fr\)/)
})

it("keeps clock calibration still and slides only when a date is chosen", async () => {
  vi.setSystemTime(new Date(2026, 11, 15, 10))
  const { container } = open()
  expect(screen.getByRole("heading", { name: "12月15日 · 今天" })).toBeInTheDocument()
  await screen.findByRole("heading", { name: "12月16日 · 今天" })
  expect(container.querySelector(".animate-day-next, .animate-day-prev")).toBeNull()
  fireEvent.click(screen.getByRole("button", { name: tomorrow }))
  expect(container.querySelector(".animate-day-next")).toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "今天" }))
  expect(container.querySelector(".animate-day-prev")).toBeInTheDocument()
})

it("shows both traces of a moved task", async () => {
  const user = userEvent.setup()
  open()
  await screen.findByRole("link", { name: "复习任务 0" })
  expect(screen.getByText(/距目标还有 14 天/)).toBeInTheDocument()
  await user.click(screen.getByRole("button", { name: "Tina 顺延" }))
  expect(await screen.findByText("今天更宽裕")).toBeInTheDocument()
  await user.keyboard("{Escape}")
  fireEvent.click(screen.getByRole("button", { name: yesterday }))
  await user.click(screen.getByRole("button", { name: "查看顺延理由" }))
  expect(await screen.findByText("今天更宽裕")).toBeInTheDocument()
  await user.keyboard("{Escape}")
  fireEvent.click(screen.getByRole("button", { name: /跳到/ }))
  expect(screen.getByRole("link", { name: "复习任务 0" })).toBeInTheDocument()
})

it("locks immediately and reconciles the refreshed plan version", async () => {
  open()
  await screen.findByRole("link", { name: "复习任务 0" })
  fireEvent.click(screen.getByRole("button", { name: "固定这天" }))
  expect(screen.getByRole("button", { name: "已固定" })).toBeDisabled()
  await waitFor(() => expect(screen.getByRole("button", { name: "已固定" })).toBeEnabled())
  fireEvent.click(screen.getByRole("button", { name: "已固定" }))
  expect(fetchMock).toHaveBeenLastCalledWith(expect.stringMatching(/planning\/tasks\/task-0$/), expect.objectContaining({
    method: "PATCH", body: JSON.stringify({ locked: false, expected_version: 13 }),
  }))
  await waitFor(() => expect(screen.getByRole("button", { name: "固定这天" })).toBeEnabled())
})

it("rolls back an optimistic lock when the request fails", async () => {
  const base = fetchMock.getMockImplementation()!
  let rejectLock!: (value: Response) => void
  fetchMock.mockImplementation((url, init) => init?.method === "PATCH"
    ? new Promise((resolve) => { rejectLock = resolve }) : base(url, init))
  open()
  await screen.findByRole("link", { name: "复习任务 0" })
  fireEvent.click(screen.getByRole("button", { name: "固定这天" }))
  expect(screen.getByRole("button", { name: "已固定" })).toHaveAttribute("aria-pressed", "true")
  await act(async () => { rejectLock(new Response(null, { status: 500 })) })
  expect(screen.getByRole("button", { name: "固定这天" })).toBeEnabled()
})

it("restores the selected date on direct entry, remount, Back and Forward", async () => {
  const last = days[13].date
  const view = open("/calendar?date=" + last)
  expect(await screen.findByRole("link", { name: "复习任务 13" })).toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: today }))
  expect(screen.getByLabelText("URL")).toHaveTextContent("?date=" + today)
  fireEvent.click(screen.getByRole("button", { name: "后退" }))
  expect(screen.getByRole("link", { name: "复习任务 13" })).toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "前进" }))
  expect(view.container.querySelector(".animate-day-next, .animate-day-prev")).toBeNull()
  const url = screen.getByLabelText("URL").textContent!
  view.unmount()
  open(url)
  expect(await screen.findByRole("link", { name: "复习任务 0" })).toBeInTheDocument()
})

it("switches range and navigates by day, week and month", async () => {
  open("/calendar?date=2026-02-30")
  await screen.findByRole("link", { name: "复习任务 0" })
  const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }))
  click("日")
  expect(screen.queryByRole("button", { name: today })).toBeNull()
  click("下一天")
  expect(screen.getByLabelText("URL")).toHaveTextContent(tomorrow)
  click("周")
  expect(await screen.findByRole("button", { name: tomorrow })).toHaveAttribute("aria-pressed", "true")
  click("下一周")
  expect(screen.getByLabelText("URL")).toHaveTextContent(shift(tomorrow, 7))
  click("月")
  click("下个月")
  expect(screen.getByLabelText("URL")).toHaveTextContent("2027-01-01")
  click("今天")
  expect(await screen.findByRole("link", { name: "复习任务 0" })).toBeInTheDocument()
})

it("shows legacy rows alongside a retryable plan failure", async () => {
  fetchMock.mockImplementationOnce(async () => new Response(null, { status: 500 }))
  open("/calendar?date=" + yesterday)
  expect(await screen.findByText("暂时没连上学习日历，可以再试一次。")).toBeInTheDocument()
  expect(await screen.findByText(expired.title)).toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "重新读取日历" }))
  expect(await screen.findByRole("button", { name: "查看顺延理由" })).toBeInTheDocument()
})

it("saves catch-up and rest days and sends current schedule context to the global Tina rail", async () => {
  const user = userEvent.setup()
  const view = open()
  await screen.findByRole("link", { name: "复习任务 0" })
  await user.click(screen.getByRole("button", { name: "让 Tina 帮我调排期" }))
  expect(tina.setTinaContextLabel).toHaveBeenCalledWith("学习排期")
  expect(tina.openTinaWithPrompt).toHaveBeenCalledWith(expect.stringMatching(/20 \/ 60 分钟[\s\S]*复习任务 0/))
  await user.click(screen.getByRole("button", { name: "排期偏好设置" }))
  const dialog = await screen.findByRole("dialog", { name: "排期偏好设置" })
  await user.click(await within(dialog).findByRole("button", { name: "周一设为弹性缓冲日" }))
  await user.click(within(dialog).getByRole("button", { name: "周二设为休息日" }))
  await user.click(within(dialog).getByRole("button", { name: "保存偏好" }))
  await waitFor(() => expect(fetchMock.mock.calls.some(([url, init]) => String(url).endsWith("/preferences") && init?.method === "PUT"
    && JSON.parse(String(init.body)).catchup_weekdays.join() === "1,6" && JSON.parse(String(init.body)).rest_weekdays.join() === "0,2"
    && JSON.parse(String(init.body)).expected_version === 12)).toBe(true))
  view.unmount()
  expect(tina.setTinaContextLabel).toHaveBeenLastCalledWith(null)
})

it.each([404, 501])("shows real history and restoration plus the future empty state after %s", async (status) => {
  fetchMock.mockImplementationOnce(async () => new Response(null, { status }))
  const user = userEvent.setup()
  open()
  await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining("history?days=60"), expect.anything()))
  await user.click(screen.getByRole("button", { name: yesterday }))
  await user.click(await screen.findByRole("button", { name: "恢复" }))
  expect(await screen.findByRole("link", { name: /复习历史错题/ })).toBeInTheDocument()
  await user.click(screen.getByRole("button", { name: tomorrow }))
  expect(screen.getByText("还没有排好学习计划")).toBeInTheDocument()
  expect(screen.queryByRole("button", { name: "排期偏好设置" })).toBeNull()
  expect(screen.queryByRole("button", { name: "智能顺延" })).toBeNull()
})

it.each([false, true])("returns focus to the opener after Escape in the dialog (mobile=%s)", async (mobile) => {
  const media = window.matchMedia
  vi.stubGlobal("matchMedia", (query: string) => ({ ...media(query), matches: mobile && query === "(max-width: 767px)" }))
  open()
  const opener = await screen.findByRole("button", { name: "排期偏好设置" })
  fireEvent.click(opener)
  const dialog = await screen.findByRole("dialog", { name: "排期偏好设置" })
  expect(dialog).toHaveAccessibleDescription("安排每天学多久，也给复习和休息留些空间。")
  fireEvent.keyDown(dialog, { key: "Escape" })
  await waitFor(() => expect(opener).toHaveFocus())
})

it("focuses a stable calendar heading if a successful save removes the opener", async () => {
  const base = fetchMock.getMockImplementation()!
  let saved = false
  fetchMock.mockImplementation((url, init) => {
    if (String(url).endsWith("/preferences") && init?.method === "PUT") saved = true
    if (String(url).includes("/plan?") && saved) return Promise.resolve(new Response(null, { status: 501 }))
    return base(url, init)
  })
  open()
  const opener = await screen.findByRole("button", { name: "排期偏好设置" })
  fireEvent.click(opener)
  fireEvent.click(await screen.findByRole("button", { name: "保存偏好" }))
  await waitFor(() => expect(opener).not.toBeInTheDocument())
  await waitFor(() => expect(screen.getByRole("heading", { name: "2026年12月" })).toHaveFocus())
})

it("merges live Calendar task status without losing the planned date or rationale", async () => {
  open("/calendar?date=" + today)
  await screen.findByRole("link", { name: "复习任务 0" })
  await act(async () => {
    window.dispatchEvent(new CustomEvent("zhishi-tasks", { detail: { pending_count: 1, tasks: [
      { id: "task-0", for_date: yesterday, status: "completed", title: "复习任务 0", kind: "quiz" },
      { id: "issued", for_date: today, status: "pending", title: "刚派发的日历任务", kind: "quiz" },
    ] } }))
  })
  expect(screen.getByRole("link", { name: "复习任务 0" })).toBeInTheDocument()
  expect(screen.getByText(/已核销/)).toBeInTheDocument()
  expect(screen.getByRole("button", { name: "Tina 顺延" })).toBeInTheDocument()
  expect(screen.getByRole("link", { name: /刚派发的日历任务/ })).toBeInTheDocument()
})
