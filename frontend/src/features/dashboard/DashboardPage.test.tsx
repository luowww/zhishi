import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter } from "react-router-dom"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  profileGet: vi.fn(),
  ensureToday: vi.fn(),
  putGoal: vi.fn(),
  getActivity: vi.fn(),
  getStreak: vi.fn(),
  getStats: vi.fn(),
}))

vi.mock("react-router-dom", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router-dom")>()
  return {
    ...actual,
    useNavigate: () => mocks.navigate,
  }
})

vi.mock("@/components/layout/AppShell", () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => <div data-testid="app-shell">{children}</div>,
}))

vi.mock("@/context/AuthContext", () => ({
  useAuth: () => ({
    user: { id: 1, email: "me@example.com", nickname: "林远", is_active: true },
  }),
}))

vi.mock("@/hooks/usePageSync", () => ({
  usePageSync: vi.fn(),
  onPageSynced: () => () => {},
}))

vi.mock("@/lib/api", () => ({
  profileApi: {
    get: (...args: unknown[]) => mocks.profileGet(...args),
  },
  tasksApi: {
    ensureToday: (...args: unknown[]) => mocks.ensureToday(...args),
    putGoal: (...args: unknown[]) => mocks.putGoal(...args),
  },
  analyticsApi: {
    getActivity: (...args: unknown[]) => mocks.getActivity(...args),
    getStreak: (...args: unknown[]) => mocks.getStreak(...args),
    getStats: (...args: unknown[]) => mocks.getStats(...args),
  },
}))

import { DashboardPage } from "./DashboardPage"

describe("DashboardPage · 1:1 外部端安静工作台排版与交互", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.profileGet.mockResolvedValue({
      nickname: "林远",
      has_goal: true,
      onboarding_status: "completed",
      goal: { text: "三个月内系统掌握考研数学一", valid_until: "2026-12-30" },
    })
    mocks.ensureToday.mockResolvedValue({
      goal: { text: "三个月内系统掌握考研数学一", valid_until: "2026-12-30" },
      tasks: [
        {
          id: "t1",
          kind: "quiz",
          title: "刷 10 道等价无穷小专项题",
          description: "针对中值定理前置断点巩固练习",
          status: "pending",
          action: "开始刷题",
          href: "/quiz/practice",
        },
        {
          id: "t2",
          kind: "learn",
          title: "完成第 1 讲极限定义学习",
          description: "已完成关卡验收",
          status: "completed",
          action: "去学习",
          href: "/study",
        },
      ],
      day_complete: false,
      refill_pending: false,
    })
    mocks.putGoal.mockResolvedValue({})
    mocks.getActivity.mockResolvedValue({ today_active_seconds: 2880, today_quiz_seconds: 900 })
    mocks.getStreak.mockResolvedValue({ current_streak: 12, best_streak: 21 })
    mocks.getStats.mockResolvedValue({ questions: { answered: 164, accuracy_rate: 0.784 } })
  })

  it("按外部端安静工作台呈现：裸问候标题 + 单张通栏「我的目标」大圆角卡 + 「今日任务」堆叠卡", async () => {
    render(
      <MemoryRouter>
        <DashboardPage />
      </MemoryRouter>,
    )

    const heading = await screen.findByRole("heading", { level: 1, name: /林远/ })
    expect(heading.className).toContain("text-page-title")

    const goalSection = screen.getByRole("region", { name: "我的目标" })
    expect(goalSection.className).toContain("rounded-2xl")
    expect(goalSection).toHaveTextContent("当前学习目标")
    expect(goalSection).toHaveTextContent("三个月内系统掌握考研数学一")
    expect(goalSection).toHaveTextContent("和 Tina 调整目标")
    expect(goalSection).toHaveTextContent("今日学习 48 分钟")
    expect(goalSection).toHaveTextContent("连续学习 12 天")

    const tasksSection = screen.getByRole("region", { name: "今日任务" })
    expect(tasksSection).toHaveTextContent("刷 10 道等价无穷小专项题")
    expect(tasksSection).toHaveTextContent("已完成 1/2")
    expect(tasksSection).not.toHaveTextContent("已恢复")
  })

  it("支持在目标卡内直接编辑并保存学习目标", async () => {
    const user = userEvent.setup()
    render(
      <MemoryRouter>
        <DashboardPage />
      </MemoryRouter>,
    )

    await screen.findByText("三个月内系统掌握考研数学一")
    await user.click(screen.getByRole("button", { name: /编辑目标/ }))

    const input = screen.getByRole("textbox")
    await user.clear(input)
    await user.type(input, "冲刺 408 数据结构与操作系统")
    await user.click(screen.getByRole("button", { name: "更新" }))

    await waitFor(() => {
      expect(mocks.putGoal).toHaveBeenCalledWith({ text: "冲刺 408 数据结构与操作系统" })
    })
  })

  it("点击待完成任务胶囊按钮跳转到对应学习路径", async () => {
    const user = userEvent.setup()
    render(
      <MemoryRouter>
        <DashboardPage />
      </MemoryRouter>,
    )

    const cta = await screen.findByRole("button", { name: /开始刷题/ })
    expect(cta.className).toContain("rounded-full")
    await user.click(cta)
    expect(mocks.navigate).toHaveBeenCalledWith("/quiz/practice")
  })
})
