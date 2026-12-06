import { render, screen } from "@testing-library/react"
import { MemoryRouter } from "react-router-dom"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { LearningAnalyticsPage } from "./LearningAnalyticsPage"

const getStatsMock = vi.fn()
const getTagStatsMock = vi.fn()
const listReportsMock = vi.fn()
const getLatestReportMock = vi.fn()
const listAchievementsMock = vi.fn()

vi.mock("@/components/layout/AppShell", () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

vi.mock("@/hooks/usePageSync", () => ({
  usePageSync: () => {},
  onPageSynced: () => () => {},
}))

vi.mock("@/lib/api", () => ({
  analyticsApi: {
    getStats: (...args: unknown[]) => getStatsMock(...args),
    getTagStats: (...args: unknown[]) => getTagStatsMock(...args),
  },
  reportsApi: {
    list: (...args: unknown[]) => listReportsMock(...args),
    getLatest: (...args: unknown[]) => getLatestReportMock(...args),
    generate: vi.fn(),
  },
  achievementsApi: {
    list: (...args: unknown[]) => listAchievementsMock(...args),
  },
}))

describe("LearningAnalyticsPage · 进度页容错与渲染回归", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("接口返回空对象或缺少数组/正文子字段时不白屏崩溃，安全降级渲染", async () => {
    getStatsMock.mockResolvedValue({
      questions: { answered: 10, total: 20, accuracy_rate: 0.8 },
    })
    getTagStatsMock.mockResolvedValue({})
    listReportsMock.mockResolvedValue({})
    getLatestReportMock.mockResolvedValue({})
    listAchievementsMock.mockResolvedValue({})

    render(
      <MemoryRouter initialEntries={["/analytics"]}>
        <LearningAnalyticsPage />
      </MemoryRouter>,
    )

    expect(await screen.findByRole("heading", { name: "进度" })).toBeInTheDocument()
    expect(screen.getByText("暂无报告，点击「生成学习报告」获取 AI 分析与建议。")).toBeInTheDocument()
    expect(screen.getByText("暂无会话记录")).toBeInTheDocument()
    expect(screen.getByText("暂无作答记录")).toBeInTheDocument()
  })
})
