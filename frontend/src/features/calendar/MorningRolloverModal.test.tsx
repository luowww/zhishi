import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter } from "react-router-dom"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { MorningRolloverModal } from "./MorningRolloverModal"
import { resetPlanningCapability } from "@/lib/planningApi"
import { TASKS_EVENT } from "@/lib/taskNotify"

let account = 0
vi.mock("@/context/AuthContext", () => ({ useAuth: () => ({ authPhase: "authed", username: `morning-${account}`, user: {} }) }))
const fetchMock = vi.fn<typeof fetch>()
const today = "2026-12-15"
const now = new Date("2026-12-15T09:00:00+08:00")
const title = "还有 2 项可以重新安排"
const overdue = ["a", "b"].map(id => ({ id, title: `学习 ${id}`, task_date: "2026-12-14", kind: "quiz", status: "overdue", estimated_minutes: 20 }))
const preview = {
  id: "p1", status: "pending_confirmation", base_version: 12, summary: "保留今日节奏", strategy_rationale: "优先利用缓冲日",
  changes: overdue.map(task => ({ change_id: task.id, task_id: task.id, title: task.title, from_date: task.task_date,
    to_date: "2026-12-17", reason_tags: ["负荷最轻"], reason: "周四有更多时间趁热复测", load_before: 30, load_after: 50, budget_minutes: 60 })),
}
function open() {
  return render(<MemoryRouter><MorningRolloverModal /></MemoryRouter>)
}
beforeEach(() => {
  vi.setSystemTime(now)
  account += 1
  localStorage.clear()
  resetPlanningCapability()
  vi.stubGlobal("fetch", fetchMock.mockImplementation(async (input) => {
    const url = String(input)
    if (url.endsWith("/ack")) return new Response(null, { status: 204 })
    if (url.includes("/reminders")) return Response.json({ items: [{ id: "r1", kind: "overdue_rollover", task_ids: ["a", "b"] }] })
    if (url.includes("/plan?")) return Response.json({ version: 12, today, timezone: "Asia/Shanghai", day_boundary_hour: 4,
      overdue_task_count: 2, days: [{ date: overdue[0].task_date, tasks: overdue }, { date: today, planned_minutes: 50, budget_minutes: 60 }] })
    if (url.endsWith("/confirm")) return Response.json({ preview_id: "p1", status: "applied", version: 13 })
    if (url.endsWith("/preview")) return Response.json(preview)
    return Response.json({ pending_count: 0, tasks: [] })
  }))
})
afterEach(() => { cleanup(); fetchMock.mockReset(); vi.unstubAllGlobals(); vi.useRealTimers() })

it("explains the preview, applies only checked changes, and refreshes today's tasks", async () => {
  const user = userEvent.setup()
  const refreshed = vi.fn()
  window.addEventListener(TASKS_EVENT, refreshed, { once: true })
  open()
  expect(await screen.findByRole("dialog", { name: title })).toBeInTheDocument()
  expect(screen.getByText(/共约 40 分钟。今天原本已有 50 分钟安排/)).toBeInTheDocument()
  await user.click(screen.getByRole("button", { name: "看看智能顺延方案" }))
  expect(await screen.findByText("优先利用缓冲日")).toBeInTheDocument()
  expect(screen.getByText("保留今日节奏")).toBeInTheDocument()
  expect(screen.getAllByText("负荷最轻")).toHaveLength(2)
  expect(screen.getAllByText("周四有更多时间趁热复测")).toHaveLength(2)
  expect(screen.getAllByText("30→50 / 60 分钟")).toHaveLength(2)
  await user.click(screen.getByRole("checkbox", { name: "学习 b" }))
  await user.click(screen.getByRole("button", { name: "就按这个安排" }))
  expect(fetchMock).toHaveBeenCalledWith(expect.stringMatching(/\/preview\/p1\/confirm$/), expect.objectContaining({
    body: JSON.stringify({ expected_version: 12, selected_change_ids: ["a"] }),
    headers: expect.objectContaining({ "Idempotency-Key": expect.any(String) }),
  }))
  await waitFor(() => expect(refreshed).toHaveBeenCalledOnce())
  expect(screen.queryByRole("dialog")).toBeNull()
})

it("acknowledges shown and dismissed and stays closed on remount", async () => {
  const user = userEvent.setup()
  const view = open()
  await user.click(await screen.findByRole("button", { name: "今天先不用提醒" }))
  expect(Object.keys(localStorage).some((key) => key.startsWith("zhujian.rolloverDismissed.") && key.includes(`morning-${account}`) && key.includes(today))).toBe(true)
  for (const action of ["shown", "dismissed"]) {
    expect(fetchMock).toHaveBeenCalledWith(expect.stringMatching(/\/r1\/ack$/), expect.objectContaining({ body: JSON.stringify({ action }) }))
  }
  view.unmount()
  await act(async () => { open() })
  expect(screen.queryByRole("dialog")).toBeNull()
  expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/ack"))).toHaveLength(2)
})

it.each([404, 501])("stays silent when reminders return %s", async (status) => {
  fetchMock.mockImplementation(async () => new Response(null, { status }))
  const view = open()
  await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce())
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  view.unmount()
})

it.each([[409, "PLAN_VERSION_CONFLICT", /学习安排刚有变化/], [410, "PREVIEW_EXPIRED", /上一份方案已经过期/]] as const)(
  "refreshes a %s preview and waits for the learner to confirm again", async (status, code, message) => {
    const original = fetchMock.getMockImplementation()!
    let needsRecovery = false
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.endsWith("/confirm") && !needsRecovery) {
        needsRecovery = true
        return Response.json({ code }, { status })
      }
      if (needsRecovery && url.includes("/plan?")) {
        return Response.json({ version: 13, today, timezone: "Asia/Shanghai", day_boundary_hour: 4,
          overdue_task_count: 2, days: [{ date: overdue[0].task_date, tasks: overdue }] })
      }
      if (needsRecovery && url.endsWith("/preview")) {
        return Response.json({ ...preview, id: "p2", base_version: 13, summary: "重新核对后的排期", changes: preview.changes.map((row) => ({ ...row, change_id: row.change_id + "-new" })) })
      }
      return original(input, init)
    })
    const user = userEvent.setup()
    open()
    await user.click(await screen.findByRole("button", { name: "看看智能顺延方案" }))
    await user.click(await screen.findByRole("checkbox", { name: "学习 b" }))
    await user.click(screen.getByRole("button", { name: "就按这个安排" }))
    expect(await screen.findByText(message)).toBeInTheDocument()
    expect(screen.getByText("重新核对后的排期")).toBeInTheDocument()
    expect(screen.getByRole("checkbox", { name: "学习 a" })).toBeChecked()
    expect(screen.getByRole("checkbox", { name: "学习 b" })).not.toBeChecked()
    const previews = fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/preview"))
    expect(previews).toHaveLength(2)
    expect(JSON.parse(String(previews[1][1]?.body)).expected_version).toBe(13)
    expect((previews[0][1]?.headers as Record<string, string>)["Idempotency-Key"])
      .not.toBe((previews[1][1]?.headers as Record<string, string>)["Idempotency-Key"])
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/confirm"))).toHaveLength(1)
  },
)

it("stays silent when no overdue reminder is due", async () => {
  fetchMock.mockResolvedValueOnce(Response.json({ items: [{ id: "p", kind: "pace_warning", task_ids: [] }] }))
  open()
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
  expect(screen.queryByRole("dialog")).toBeNull()
})

it("uses the native BottomSheet below 768px", async () => {
  const original = window.matchMedia
  vi.stubGlobal("matchMedia", (query: string) => ({
    ...original(query), matches: query === "(max-width: 767px)",
  }))
  open()
  const sheet = await screen.findByRole("dialog", { name: title })
  expect(sheet).toHaveClass("bottom-sheet")
  expect(sheet).toHaveAccessibleDescription(/共约 40 分钟/)
})

it("previews merging into today before sending a confirmation", async () => {
  open()
  fireEvent.click(await screen.findByRole("button", { name: "并入今天一起做" }))
  const confirm = await screen.findByRole("button", { name: "就按这个安排" })
  expect(fetchMock).toHaveBeenCalledWith(expect.stringMatching(/\/preview$/), expect.objectContaining({
    body: expect.stringContaining('"mode":"move_to_today"'),
  }))
  expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("/confirm"))).toBe(false)
  fireEvent.click(confirm)
  await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("/confirm"))).toBe(true))
})

it("rechecks at due_at after opening the app early", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
  vi.setSystemTime(now)
  const base = fetchMock.getMockImplementation()!
  const due = new Date(now.getTime() + 60_000).toISOString()
  fetchMock.mockImplementation((url, init) => String(url).includes("/reminders") && init?.method === "GET"
    ? Promise.resolve(Response.json({ items: [{ id: "due", kind: "overdue_rollover", task_ids: ["a", "b"], due_at: due }] }))
    : base(url, init))
  await act(async () => { open() })
  expect(screen.queryByRole("dialog")).toBeNull()
  expect(localStorage.length).toBe(0)
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
  expect(screen.getByRole("dialog", { name: title })).toBeInTheDocument()
})

it("retries a transient reminder error without deduplicating the day", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
  vi.setSystemTime(now)
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 500 }))
  await act(async () => { open() })
  expect(localStorage.length).toBe(0)
  await act(async () => { await vi.advanceTimersByTimeAsync(15_000) })
  expect(screen.getByRole("dialog", { name: title })).toBeInTheDocument()
})

it("rechecks at a server study-day boundary even when the device task day stays the same", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
  const start = new Date(2026, 11, 15, 12, 59)
  vi.setSystemTime(start)
  const base = fetchMock.getMockImplementation()!
  const serverStart = Date.parse("2026-12-15T07:59:00Z")
  fetchMock.mockImplementation((url, init) => {
    const elapsed = Date.now() - start.getTime()
    const nextDay = elapsed >= 60_000
    if (String(url).includes("/reminders") && init?.method === "GET") return Promise.resolve(Response.json({
      server_now: new Date(serverStart + elapsed).toISOString(),
      items: nextDay ? [{ id: "r2", kind: "overdue_rollover", task_ids: ["a", "b"] }] : [],
    }))
    if (String(url).includes("/plan?")) return Promise.resolve(Response.json({
      version: 12, today: nextDay ? today : "2026-12-14", timezone: "Asia/Shanghai", day_boundary_hour: 16,
      days: [{ date: overdue[0].task_date, tasks: overdue }],
    }))
    return base(url, init)
  })
  await act(async () => { open() })
  expect(screen.queryByRole("dialog")).toBeNull()
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
  expect(screen.getByRole("dialog", { name: title })).toBeInTheDocument()
})

it.each(["account switch", "unmount"])("does not send deferred dismissal after %s", async (action) => {
  const base = fetchMock.getMockImplementation()!
  let finishShown!: (response: Response) => void
  fetchMock.mockImplementation((url, init) => {
    if (String(url).endsWith("/ack") && init?.body === JSON.stringify({ action: "shown" }) && !finishShown) {
      return new Promise((resolve) => { finishShown = resolve })
    }
    if (String(url).includes("/reminders?") && action === "account switch" && planningSwitched) {
      return Promise.resolve(Response.json({ items: [] }))
    }
    return base(url, init)
  })
  let planningSwitched = false
  const view = open()
  fireEvent.click(await screen.findByRole("button", { name: "今天先不用提醒" }))
  if (action === "unmount") view.unmount()
  else await act(async () => {
    planningSwitched = true
    account += 1
    resetPlanningCapability()
    view.rerender(<MemoryRouter><MorningRolloverModal /></MemoryRouter>)
  })
  await act(async () => { finishShown(new Response(null, { status: 204 })) })
  expect(fetchMock.mock.calls.filter(([, init]) => init?.body === JSON.stringify({ action: "dismissed" }))).toHaveLength(0)
})

it("drops the confirmation callback after its flow unmounts", async () => {
  const base = fetchMock.getMockImplementation()!
  let finish!: (response: Response) => void
  fetchMock.mockImplementation((url, init) => String(url).endsWith("/confirm")
    ? new Promise((resolve) => { finish = resolve }) : base(url, init))
  const view = open()
  fireEvent.click(await screen.findByRole("button", { name: "看看智能顺延方案" }))
  fireEvent.click(await screen.findByRole("button", { name: "就按这个安排" }))
  view.unmount()
  await act(async () => finish(Response.json({ preview_id: "p1", status: "applied", version: 13 })))
  expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("/tasks/today"))).toBe(false)
  expect(fetchMock.mock.calls.some(([, init]) => init?.body === JSON.stringify({ action: "dismissed" }))).toBe(false)
})
