import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter } from "react-router-dom"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { TASKS_EVENT } from "@/lib/taskNotify"
import { resetPlanningCapability } from "@/lib/planningApi"

const mocks = vi.hoisted(() => ({
  getProfile: vi.fn(),
  ensureToday: vi.fn(),
  putGoal: vi.fn(),
  restore: vi.fn(),
  getToday: vi.fn(),
  getHistory: vi.fn(),
  authed: false,
  getActivity: vi.fn(),
  getStreak: vi.fn(),
  getStats: vi.fn(),
  zhixuPull: vi.fn(),
  openTinaWithPrompt: vi.fn(),
  openTinaCamera: vi.fn(),
  navigate: vi.fn(),
}))

vi.mock("react-router-dom", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router-dom")>()
  return { ...actual, useNavigate: () => mocks.navigate }
})

vi.mock("@/context/AuthContext", () => ({
  useAuth: () => ({ authPhase: mocks.authed ? "authed" : "unknown", username: "dashboard-test", user: { id: 1, nickname: "林远", email: "me@example.com" } }),
}))

vi.mock("@/context/UIContext", () => ({
  useUI: () => ({
    sidebarCollapsed: false,
    rightPanelOpen: false,
    mobileMenuOpen: false,
    hasCustomRightPanel: false,
    tinaOpen: false,
    tinaContextLabel: null,
    tinaPendingPrompt: null,
    tinaCameraPending: false,
    toggleSidebar: vi.fn(),
    setSidebarCollapsed: vi.fn(),
    toggleRightPanel: vi.fn(),
    setRightPanelOpen: vi.fn(),
    setMobileMenuOpen: vi.fn(),
    toggleMobileMenu: vi.fn(),
    registerRightPanel: () => () => {},
    toggleTina: vi.fn(),
    setTinaOpen: vi.fn(),
    setTinaContextLabel: vi.fn(),
    openTinaWithPrompt: mocks.openTinaWithPrompt,
    consumeTinaPrompt: vi.fn(),
    openTinaCamera: mocks.openTinaCamera,
    consumeTinaCamera: vi.fn(),
  }),
}))

vi.mock("@/components/layout/AppShell", () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => <div data-testid="app-shell">{children}</div>,
}))

vi.mock("@/hooks/usePageSync", () => ({
  usePageSync: vi.fn(),
  onPageSynced: () => () => {},
}))

vi.mock("@/lib/api", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/api")>(),
  authApi: { zhixuPull: mocks.zhixuPull },
  profileApi: { get: mocks.getProfile },
  tasksApi: { ensureToday: mocks.ensureToday, putGoal: mocks.putGoal, restore: mocks.restore, getToday: mocks.getToday, getHistory: mocks.getHistory },
  analyticsApi: {
    getActivity: mocks.getActivity,
    getStreak: mocks.getStreak,
    getStats: mocks.getStats,
  },
  pluginUiApi: { listSkills: vi.fn().mockResolvedValue({ skills: [] }) },
}))

import { DashboardPage } from "./DashboardPage"

describe("DashboardPage · 新版「今日」极简聚焦页（02.05.02）", () => {
  beforeEach(() => {
    vi.setSystemTime(new Date(2026, 11, 16, 10))
    vi.resetAllMocks()
    mocks.authed = false
    mocks.zhixuPull.mockResolvedValue(null)
    mocks.getProfile.mockResolvedValue({
      nickname: "林远",
      has_goal: true,
      onboarding_status: "completed",
      goal: { text: "2027 考研数学一" },
    })
    mocks.getActivity.mockResolvedValue({ today_active_seconds: 1800 })
    mocks.getStreak.mockResolvedValue({ current_streak: 5 })
    mocks.getStats.mockResolvedValue({ questions: { accuracy_rate: 0.82 } })
    mocks.putGoal.mockResolvedValue({ ok: true })
    mocks.getToday.mockResolvedValue({ tasks: [], pending_count: 0 })
    mocks.getHistory.mockResolvedValue({ tasks: [] })
    mocks.ensureToday.mockResolvedValue({
      pending_count: 1,
      goal: { text: "2027 考研数学一" },
      tasks: [
        {
          id: "t-1",
          title: "完成微分中值定理空白二刷",
          description: "核验积分因子前置断点",
          status: "pending",
          kind: "quiz",
          href: "/quiz/session?session_id=assigned",
          for_date: "2026-12-14",
          checker: "quiz",
        },
      ],
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    resetPlanningCapability()
  })

  it("calibrates the study day without animating the initial task list", async () => {
    mocks.authed = true
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      version: 12, today: "2026-12-15", timezone: "Asia/Shanghai", day_boundary_hour: 4, days: [],
    })))
    const { container } = render(<MemoryRouter><DashboardPage /></MemoryRouter>)
    const date = () => screen.getAllByRole("button", { name: "2026-12-15" })[0]
    expect(date()).toHaveAttribute("aria-pressed", "false")
    await waitFor(() => expect(date()).toHaveAttribute("aria-pressed", "true"))
    expect(container.querySelector(".animate-day-next, .animate-day-prev")).toBeNull()
  })

  it("uses real task history when planning is unavailable and switches back to today", async () => {
    vi.setSystemTime(new Date(2026, 11, 16, 9))
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 501 })))
    mocks.authed = true
    mocks.getToday.mockResolvedValue({ pending_count: 1, tasks: [{
      id: "today", title: "今日复习", kind: "quiz", for_date: "2026-12-16", status: "pending",
    }] })
    mocks.getHistory.mockResolvedValue({ tasks: [{
      id: "yesterday", title: "昨天完成的复习", kind: "quiz", for_date: "2026-12-15", status: "completed",
    }, { id: "future", title: "历史接口误带的未来任务", kind: "learn", for_date: "2026-12-17", status: "pending" }] })
    const user = userEvent.setup()
    const { container } = render(<MemoryRouter><DashboardPage /></MemoryRouter>)
    expect(container.querySelectorAll(".animate-day-next, .animate-day-prev")).toHaveLength(0)
    await user.click(screen.getAllByRole("button", { name: "2026-12-15" })[0])
    await waitFor(() => expect(mocks.getHistory).toHaveBeenCalledWith(7))
    expect((await screen.findAllByRole("link", { name: /昨天完成的复习/ })).length).toBeGreaterThan(0)
    expect(container.querySelectorAll(".animate-day-prev")).toHaveLength(2)
    await user.click(screen.getAllByRole("button", { name: "2026-12-17" })[0])
    expect(screen.getAllByText("这一天还没有排好学习计划。").length).toBeGreaterThan(0)
    expect(screen.queryByText("历史接口误带的未来任务")).toBeNull()
    expect(container.querySelectorAll(".animate-day-next")).toHaveLength(2)
    await user.click(screen.getAllByRole("button", { name: "回到今天" })[0])
    expect(container.querySelectorAll(".animate-day-prev")).toHaveLength(2)
    expect((await screen.findAllByRole("link", { name: /今日复习/ })).length).toBeGreaterThan(0)
    expect(screen.getAllByRole("link", { name: "日历" })[0]).toHaveAttribute("href", "/calendar")
  })

  it("渲染目标标题、今日任务且不渲染手动勾选 Checkbox", async () => {
    render(
      <MemoryRouter>
        <DashboardPage />
      </MemoryRouter>,
    )

    await waitFor(() => {
      expect(screen.getAllByText("完成微分中值定理空白二刷").length).toBeGreaterThan(0)
    })
    expect(screen.queryByRole("checkbox")).toBeNull()
  })

  it("在居中输入框输入问题并提交时，跳转到全屏 /tina 并自动发送", async () => {
    const user = userEvent.setup()
    render(
      <MemoryRouter>
        <DashboardPage />
      </MemoryRouter>,
    )

    const textarea = screen.getByPlaceholderText(/哪道题卡住了/)
    await user.type(textarea, "为什么这里不能直接用罗尔定理？")
    await user.click(screen.getByRole("button", { name: "发送给 Tina" }))
    expect(mocks.navigate).toHaveBeenCalledWith("/tina", {
      state: {
        autoSend: {
          text: "为什么这里不能直接用罗尔定理？",
          attachmentIds: [],
          skill: null,
        },
      },
    })
  })

  it("优先使用任务 href，无 href 时按任务类型提供入口", async () => {
    mocks.ensureToday.mockResolvedValueOnce({
      pending_count: 4,
      tasks: [
        { id: "assigned", title: "指定会话", kind: "quiz", status: "pending", href: "/quiz/session?session_id=assigned" },
        { id: "quiz", title: "复测错题", kind: "quiz", status: "pending" },
        { id: "upload", title: "上传讲义", kind: "upload", status: "pending" },
        { id: "generate", title: "生成题目", kind: "generate", status: "pending" },
      ],
    })
    render(<MemoryRouter><DashboardPage /></MemoryRouter>)

    expect((await screen.findAllByRole("link", { name: /指定会话/ }))[0]).toHaveAttribute("href", "/quiz/session?session_id=assigned")
    expect(screen.getAllByRole("link", { name: /复测错题/ })[0]).toHaveAttribute("href", "/practice?tab=errors")
    expect(screen.getAllByRole("link", { name: /上传讲义/ })[0]).toHaveAttribute("href", "/knowledge/upload")
    expect(screen.getAllByRole("link", { name: /生成题目/ })[0]).toHaveAttribute("href", "/library")
    expect(screen.getAllByRole("link", { name: "展开整月" })[0]).toHaveAttribute("href", "/calendar?date=2026-12-16")
  })

  it("显示超时状态，恢复后按接口返回的任务状态更新", async () => {
    const user = userEvent.setup()
    const expired = { id: "expired", title: "阅读积分章节", kind: "learn", status: "expired" }
    mocks.ensureToday.mockResolvedValueOnce({ tasks: [expired], pending_count: 0, day_complete: true })
    mocks.restore.mockResolvedValueOnce({ task: { ...expired, status: "pending" } })
    render(<MemoryRouter><DashboardPage /></MemoryRouter>)

    expect((await screen.findAllByText("已超时")).length).toBeGreaterThan(0)
    expect(screen.queryByText("今日任务已完成")).toBeNull()
    expect(screen.queryByRole("link", { name: /阅读积分章节/ })).toBeNull()
    await user.click(screen.getAllByRole("button", { name: "恢复" })[0])

    expect(mocks.restore).toHaveBeenCalledWith("expired")
    expect((await screen.findAllByRole("link", { name: /阅读积分章节/ }))[0]).toHaveAttribute("href", "/library")
    expect(screen.queryByText("已超时")).toBeNull()
  })

  it("保存今日页学习目标，保留已有目标日期和属性", async () => {
    const user = userEvent.setup()
    mocks.ensureToday.mockResolvedValueOnce({
      goal: { text: "2027 考研数学一", valid_until: "2027-12-01", attributes: { subject: "math" } },
      pending_count: 0,
      tasks: [],
    })
    render(<MemoryRouter><DashboardPage /></MemoryRouter>)

    await screen.findByText(/暂无待办任务/)
    await user.click(screen.getAllByRole("button", { name: "编辑学习目标" })[0])
    const editor = screen.getByRole("dialog", { name: "编辑学习目标" })
    const input = within(editor).getByRole("textbox", { name: "学习目标" })
    await user.clear(input)
    await user.type(input, "阶段目标：线性代数")
    await user.click(within(editor).getByRole("button", { name: "保存目标" }))

    expect(mocks.putGoal).toHaveBeenCalledWith({
      text: "阶段目标：线性代数", valid_until: "2027-12-01", attributes: { subject: "math" },
    })
    expect((await screen.findAllByText(/阶段目标：线性代数/)).length).toBeGreaterThan(0)
  })

  it("手动刷新今日任务，显示完成提示和已学习分钟数", async () => {
    const user = userEvent.setup()
    render(<MemoryRouter><DashboardPage /></MemoryRouter>)
    expect(await screen.findByText(/今日已学 30 分钟/)).toBeInTheDocument()

    mocks.ensureToday.mockResolvedValueOnce({
      pending_count: 0,
      tasks: [{ id: "done", title: "练习已完成", kind: "quiz", status: "completed" }],
    })
    await user.click((await screen.findAllByRole("button", { name: "刷新任务" }))[0])

    expect(mocks.ensureToday).toHaveBeenCalledTimes(2)
    expect((await screen.findAllByText("今日任务已完成")).length).toBeGreaterThan(0)
  })

  it("在手机更多菜单提供所有入口，并支持 Escape 关闭", async () => {
    const user = userEvent.setup()
    render(<MemoryRouter><DashboardPage /></MemoryRouter>)
    await screen.findAllByText("完成微分中值定理空白二刷")
    await user.click(screen.getByRole("button", { name: "更多" }))

    const sheet = screen.getByRole("dialog", { name: "更多" })
    for (const [name, href] of [
      ["笔记", "/notes"],
      ["学情", "/analytics"],
      ["章节导图", "/study/graph"],
      ["插件", "/plugins"],
      ["学习日历", "/calendar"],
      ["全屏 Tina", "/tina"],
      ["设置", "/settings"],
    ]) {
      expect(within(sheet).getByRole("link", { name })).toHaveAttribute("href", href)
    }

    await user.keyboard("{Escape}")
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "更多" })).toBeNull())
  })

  const planDate = "2026-12-16"
  const task = { id: "new", title: "刚派发的复习", kind: "quiz", for_date: planDate, status: "pending" }
  const planTask = { ...task, task_date: planDate, locked: true }

  it("rereads planning after ensureToday and reconciles a genuine live snapshot by ID", async () => {
    vi.setSystemTime(new Date("2026-12-16T09:00:00+08:00"))
    mocks.authed = true
    let issue!: (result: unknown) => void
    mocks.ensureToday.mockImplementationOnce(() => new Promise((resolve) => { issue = resolve }))
    const fetch = vi.fn(async () => Response.json({ version: 12, today: planDate, timezone: "Asia/Shanghai", day_boundary_hour: 4,
      days: [{ date: planDate, tasks: fetch.mock.calls.length === 1 ? [] : [planTask] }],
    }))
    vi.stubGlobal("fetch", fetch)
    render(<MemoryRouter><DashboardPage /></MemoryRouter>)
    await waitFor(() => expect(mocks.ensureToday).toHaveBeenCalledOnce())
    expect(fetch).toHaveBeenCalledOnce()
    await act(async () => issue({ pending_count: 1, tasks: [task] }))
    expect((await screen.findAllByRole("link", { name: /刚派发的复习/ })).length).toBeGreaterThan(0)
    await waitFor(() => expect(fetch.mock.calls.length).toBeGreaterThan(1))
    const before = fetch.mock.calls.length
    const detail = { pending_count: 0, day_complete: true, tasks: [{ ...task, status: "completed" }] }
    const publish = () => window.dispatchEvent(new CustomEvent(TASKS_EVENT, { detail }))
    await act(async () => { publish() })
    expect(screen.getAllByRole("link", { name: /刚派发的复习/ })[0]).toHaveTextContent("已核销")
    expect(fetch).toHaveBeenCalledTimes(before + 1)
    await act(async () => { publish() })
    expect(fetch).toHaveBeenCalledTimes(before + 1)
  })

  it.each([500, 501])("waits for legacy history after a planning %s", async (status) => {
    vi.setSystemTime(new Date("2026-12-16T09:00:00+08:00"))
    mocks.authed = true
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status })))
    let finish!: (result: unknown) => void
    let fail!: (error: Error) => void
    mocks.getHistory.mockImplementationOnce(() => new Promise((resolve, reject) => { finish = resolve; fail = reject }))
    render(<MemoryRouter><DashboardPage /></MemoryRouter>)
    fireEvent.click(screen.getAllByRole("button", { name: "2026-12-15" })[0])
    await waitFor(() => expect(mocks.getHistory).toHaveBeenCalledWith(7))
    expect(screen.getAllByText("正在读取这一天的安排…")).toHaveLength(2)
    expect(screen.queryByText("这一天没有学习任务。")).toBeNull()
    if (status === 500) {
      await act(async () => finish({ tasks: [{ ...task, title: "旧记录仍可查看", for_date: "2026-12-15" }] }))
      expect(screen.getAllByRole("link", { name: /旧记录仍可查看/ })).toHaveLength(2)
      expect(screen.getAllByText("暂时没取到学习排期。")).toHaveLength(2)
    } else {
      await act(async () => fail(new Error("HTTP 500")))
      expect(screen.getAllByText("任务记录暂时没取到，可以稍后再来看看。")).toHaveLength(2)
      expect(screen.queryByText("这一天没有学习任务。")).toBeNull()
    }
  })
})
