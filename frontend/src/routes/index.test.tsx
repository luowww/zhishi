import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { MemoryRouter, useLocation } from "react-router-dom"
import { afterEach, expect, it, vi } from "vitest"
import { AppRoutes } from "."
import { UIProvider } from "@/context/UIContext"
import { TooltipProvider } from "@/components/ui/tooltip"
import { resetPlanningCapability } from "@/lib/planningApi"

const checkServer = vi.hoisted(() => vi.fn().mockResolvedValue(true))
const send = vi.hoisted(() => vi.fn())
vi.mock("@/context/AuthContext", () => ({
  useAuth: () => ({ checkServer, authPhase: "authed", username: "route-learner", user: { id: 1 } }),
}))
vi.mock("@/lib/api", async (original) => ({ ...await original<typeof import("@/lib/api")>(), isServerConfigured: () => true }))
vi.mock("@/components/layout/CloudSyncPill", () => ({ CloudSyncPill: () => null }))
vi.mock("@/features/dialogue/useTinaChat", () => ({ useTinaChat: () => ({ messages: [], send, busy: false }) }))

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); resetPlanningCapability(); send.mockClear() })
vi.mock("@/features/dialogue/DialogueFirstPage", () => ({ DialogueFirstPage: () => <h1>Tina</h1> }))
vi.mock("@/features/library/LibraryHubPage", () => ({ LibraryHubPage: () => <h1>资料</h1> }))
vi.mock("@/features/practice/PracticeHubPage", () => ({ PracticeHubPage: () => <h1>刷题</h1> }))

function CurrentLocation() {
  const { pathname, search } = useLocation()
  return <output aria-label="当前页面">{pathname}{search}</output>
}

it.each([
  ["/chat?session=s1&draft=hello&canvas=graph", "/tina?session=s1&draft=hello&canvas=graph"],
  ["/study", "/library?tab=studying"],
  ["/quiz?tab=papers", "/library?tab=papers"],
  ["/study/practice?tab=weak&tag=矩阵", "/practice?tab=weak&tag=%E7%9F%A9%E9%98%B5"],
])("redirects %s to %s", (from, to) => {
  render(<MemoryRouter initialEntries={[from]}><AppRoutes /><CurrentLocation /></MemoryRouter>)
  expect(screen.getByLabelText("当前页面")).toHaveTextContent(to)
})

const today = "2026-12-16"
const previous = "2026-12-15"

function openCalendar(path: string) {
  vi.setSystemTime(new Date("2026-12-16T12:00:00+08:00"))
  const media = window.matchMedia
  vi.stubGlobal("matchMedia", (query: string) => ({ ...media(query), matches: query === "(min-width: 768px)" }))
  const done = { id: "done", title: "已核销的今日阅读", status: "completed", for_date: today, kind: "learn" }
  const fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes("/planning/plan?")) return Response.json({ version: 3, today, timezone: "Asia/Shanghai", day_boundary_hour: 4,
      goal: { id: "goal", text: "复习高等数学", status: "active" }, days: [{ date: previous, tasks: [
        { id: "past", title: "矩阵专项练习", task_date: previous, status: "completed", kind: "quiz" },
      ] }],
    })
    if (url.includes("/history?")) return Response.json({ tasks: [
      { id: "old", title: "上个月的任务", for_date: "2026-11-10", kind: "learn", status: "expired" },
      { id: "past", title: "矩阵专项练习", for_date: previous, kind: "quiz", status: "completed" },
    ] })
    if (url.includes("/tasks/today")) return Response.json({ tasks: [done], day_complete: true, pending_count: 0, refill_pending: true })
    return Response.json({ items: [] })
  })
  vi.stubGlobal("fetch", fetch)
  render(<MemoryRouter initialEntries={[path]}><UIProvider><TooltipProvider><AppRoutes /><CurrentLocation /></TooltipProvider></UIProvider></MemoryRouter>)
  return fetch
}

it("forwards the legacy task URL date and exposes the complete grouped history", async () => {
  const fetch = openCalendar(`/tasks?date=${previous}`)
  expect(await screen.findByRole("link", { name: "矩阵专项练习" })).toBeInTheDocument()
  expect(screen.getByLabelText("当前页面")).toHaveTextContent(`/calendar?date=${previous}`)
  fireEvent.click(screen.getByRole("button", { name: "历史任务" }))
  expect(await screen.findByText("近 60 天 3 项 · 已核销 2 · 已超时 1")).toBeInTheDocument()
  expect(screen.getAllByText("上个月的任务")).not.toHaveLength(0)
  expect(screen.getByText("今日任务已完成")).toBeInTheDocument()
  expect(screen.getByText("Tina 正在评估是否补充新任务")).toBeInTheDocument()
  expect(fetch).toHaveBeenCalledWith(expect.stringContaining("/tasks/history?days=60"), expect.anything())
})

it("hands off the selected calendar day to the mounted global Tina rail", async () => {
  openCalendar(`/calendar?date=${previous}`)
  await screen.findByRole("link", { name: "矩阵专项练习" })
  fireEvent.click(screen.getByRole("button", { name: "让 Tina 帮我调排期" }))
  const rail = screen.getByTestId("tina-companion-rail")
  expect(rail).toHaveAttribute("aria-hidden", "false")
  expect(rail).toHaveTextContent("学习排期")
  await waitFor(() => expect(send).toHaveBeenCalledWith(expect.stringMatching(/复习高等数学[\s\S]*2026-12-15[\s\S]*矩阵专项练习/), []))
})
