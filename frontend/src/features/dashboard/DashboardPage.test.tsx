import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter } from "react-router-dom"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  getProfile: vi.fn(),
  ensureToday: vi.fn(),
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
  tasksApi: { ensureToday: mocks.ensureToday },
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
    mocks.ensureToday.mockResolvedValue({
      goal: { text: "2027 考研数学一" },
      tasks: [
        {
          id: "t-1",
          title: "完成微分中值定理空白二刷",
          description: "核验积分因子前置断点",
          status: "pending",
          kind: "quiz",
          action_url: "/errors",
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
})
