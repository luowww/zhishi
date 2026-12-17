import { act, render, screen } from "@testing-library/react"
import { MemoryRouter } from "react-router-dom"
import { expect, it, vi } from "vitest"
import { previousTaskDayISO, taskDayISO } from "@/lib/taskDay"
import { TASKS_EVENT } from "@/lib/taskNotify"
import { GroupedTaskHistory } from "./TasksPage"
import { useTaskHistory } from "./useTaskHistory"

function TasksPage() {
  const date = taskDayISO()
  const history = useTaskHistory(true, 60, "test", date)
  return <GroupedTaskHistory history={history} today={date} />
}

const api = vi.hoisted(() => ({ getHistory: vi.fn(), getToday: vi.fn() }))
vi.mock("@/lib/api", () => ({ tasksApi: api }))

function today(title: string) {
  return {
    pending_count: 1,
    tasks: [{ id: "today", for_date: taskDayISO(), title, kind: "quiz", status: "pending" }],
  }
}

it("历史加载失败时仍显示今日任务和提示", async () => {
  api.getHistory.mockRejectedValue(new Error("history unavailable"))
  api.getToday.mockResolvedValue(today("巩固积分练习"))
  render(<MemoryRouter><TasksPage /></MemoryRouter>)

  expect(await screen.findByText("历史任务暂时没拉取到，今天的学习安排不受影响")).toBeInTheDocument()
  expect(await screen.findAllByRole("link", { name: /巩固积分练习/ })).not.toHaveLength(0)
  expect(api.getToday).toHaveBeenCalledOnce()
})

it("今日任务在历史返回前可见，历史返回后保留今日快照", async () => {
  let resolveHistory!: (value: { tasks: ReturnType<typeof today>["tasks"] }) => void
  api.getHistory.mockReturnValue(new Promise((resolve) => { resolveHistory = resolve }))
  api.getToday.mockResolvedValue(today("最新今日任务"))
  render(<MemoryRouter><TasksPage /></MemoryRouter>)

  expect(await screen.findAllByRole("link", { name: /最新今日任务/ })).not.toHaveLength(0)
  expect(api.getHistory).toHaveBeenCalledWith(60)
  await act(async () => {
    resolveHistory({ tasks: [
      ...today("历史里的旧今日任务").tasks,
      { ...today("昨天任务").tasks[0], id: "yesterday", for_date: previousTaskDayISO() },
    ] })
  })
  expect(screen.getAllByRole("link", { name: /昨天任务/ })).not.toHaveLength(0)
  expect(screen.getAllByRole("link", { name: /最新今日任务/ })).not.toHaveLength(0)
  expect(screen.queryByRole("link", { name: /历史里的旧今日任务/ })).not.toBeInTheDocument()
})

it("较晚返回的初次 getToday 不会覆盖实时快照或广播旧数据", async () => {
  let resolveToday!: (value: ReturnType<typeof today>) => void
  api.getToday.mockReturnValue(new Promise((resolve) => { resolveToday = resolve }))
  api.getHistory.mockResolvedValue({ tasks: [] })
  render(<MemoryRouter><TasksPage /></MemoryRouter>)

  const observed = vi.fn()
  window.addEventListener(TASKS_EVENT, observed)
  try {
    act(() => { window.dispatchEvent(new CustomEvent(TASKS_EVENT, { detail: today("实时今日任务") })) })
    expect(screen.getAllByRole("link", { name: /实时今日任务/ })).not.toHaveLength(0)
    await act(async () => { resolveToday(today("过时今日任务")) })
    expect(screen.getAllByRole("link", { name: /实时今日任务/ })).not.toHaveLength(0)
    expect(screen.queryByRole("link", { name: /过时今日任务/ })).not.toBeInTheDocument()
    expect(observed).toHaveBeenCalledOnce()
  } finally {
    window.removeEventListener(TASKS_EVENT, observed)
  }
})
