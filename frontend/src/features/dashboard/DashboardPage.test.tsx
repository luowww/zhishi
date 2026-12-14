import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter } from "react-router-dom"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  getProfile: vi.fn(),
  ensureToday: vi.fn(),
  putGoal: vi.fn(),
  restore: vi.fn(),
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
  useAuth: () => ({ user: { id: 1, nickname: "林远", email: "me@example.com" } }),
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

vi.mock("@/lib/api", () => ({
  authApi: { zhixuPull: mocks.zhixuPull },
  profileApi: { get: mocks.getProfile },
  tasksApi: { ensureToday: mocks.ensureToday, putGoal: mocks.putGoal, restore: mocks.restore },
  analyticsApi: {
    getActivity: mocks.getActivity,
    getStreak: mocks.getStreak,
    getStats: mocks.getStats,
  },
}))

import { DashboardPage } from "./DashboardPage"

describe("DashboardPage · 新版「今日」极简聚焦页（02.05.02）", () => {
  beforeEach(() => {
    vi.clearAllMocks()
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

  it("在居中输入框输入问题并提交时，呼出全局 Tina 伴读栏并透传问题", async () => {
    const user = userEvent.setup()
    render(
      <MemoryRouter>
        <DashboardPage />
      </MemoryRouter>,
    )

    const textarea = screen.getByPlaceholderText(/贴入一道卡壳的题/)
    await user.type(textarea, "为什么这里不能直接用罗尔定理？")
    await user.click(screen.getByRole("button", { name: "发送给 Tina" }))
    expect(mocks.openTinaWithPrompt).toHaveBeenCalledWith("为什么这里不能直接用罗尔定理？")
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
    expect(screen.getAllByRole("link", { name: "历史任务" })[0]).toHaveAttribute("href", "/tasks")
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
      ["知识图谱", "/study/graph"],
      ["插件", "/plugins"],
      ["历史任务", "/tasks"],
      ["全屏 Tina", "/tina"],
      ["设置", "/settings"],
    ]) {
      expect(within(sheet).getByRole("link", { name })).toHaveAttribute("href", href)
    }

    await user.keyboard("{Escape}")
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "更多" })).toBeNull())
  })
})
