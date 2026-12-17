import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { LearningAnalyticsPage } from "./LearningAnalyticsPage"

const getStatsMock = vi.fn()
const getTagStatsMock = vi.fn()
const listReportsMock = vi.fn()
const getLatestReportMock = vi.fn()
const getReportMock = vi.fn()
const listAchievementsMock = vi.fn()

function PracticeDestination() {
  return <output>{useLocation().search}</output>
}

vi.mock("@/components/layout/AppShell", () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

vi.mock("@/hooks/usePageSync", () => ({
  usePageSync: () => {},
  onPageSynced: () => () => {},
}))

vi.mock("@/context/AuthContext", () => ({ useAuth: () => ({ authPhase: "authed" }) }))
vi.mock("@/lib/api", () => ({
  systemApi: { getPlugins: async () => ({ builtin: [], external: [] }) },
  analyticsApi: {
    getStats: (...args: unknown[]) => getStatsMock(...args),
    getTagStats: (...args: unknown[]) => getTagStatsMock(...args),
  },
  reportsApi: {
    list: (...args: unknown[]) => listReportsMock(...args),
    getLatest: (...args: unknown[]) => getLatestReportMock(...args),
    get: (...args: unknown[]) => getReportMock(...args),
    generate: vi.fn(),
  },
  trainingApi: {
    getActiveSession: vi.fn(),
    startTargeted: vi.fn(),
  },
  achievementsApi: {
    list: (...args: unknown[]) => listAchievementsMock(...args),
  },
}))

describe("LearningAnalyticsPage · 进度页学习报告与容错回归", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("点击薄弱考点时把完整考点名称传给刷题页", async () => {
    getStatsMock.mockResolvedValue({ questions: { total: 3, answered: 3 } })
    getTagStatsMock.mockResolvedValue({ by_tag: [{ tag: "概率 & 统计", correct_count: 1, wrong_count: 2, unknown_count: 0 }] })
    listReportsMock.mockResolvedValue({})
    getLatestReportMock.mockResolvedValue({})
    listAchievementsMock.mockResolvedValue({})

    render(<MemoryRouter initialEntries={["/analytics"]}>
      <Routes>
        <Route path="/analytics" element={<LearningAnalyticsPage />} />
        <Route path="/practice" element={<PracticeDestination />} />
      </Routes>
    </MemoryRouter>)
    await userEvent.setup().click(await screen.findByRole("button", { name: /概率 & 统计/ }))
    expect(screen.getByRole("status")).toHaveTextContent(/\?tab=weak&tag=%E6%A6%82%E7%8E%87%20%26%20%E7%BB%9F%E8%AE%A1/)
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

    expect(await screen.findByRole("heading", { name: "学情" })).toBeInTheDocument()
    expect(
      screen.getByText("暂无报告，点击右上角「生成学习报告」获取薄弱点分析与训练建议。"),
    ).toBeInTheDocument()
    expect(screen.getByText("暂无会话记录")).toBeInTheDocument()
    expect(screen.getByText("暂无作答记录")).toBeInTheDocument()
  })

  it("有学习报告时展示单张摘要入口卡、版本数徽章和查看完整报告链接", async () => {
    getStatsMock.mockResolvedValue({
      documents: { total: 6, study_zone: 6, indexed: 5, with_questions: 4, processing: 0 },
      questions: { total: 101, answered: 24, correct: 18, wrong: 4, unknown: 2, accuracy_rate: 0.75 },
      document_progress: [],
      recent_sessions: [],
      recent_answers: [],
    })
    getTagStatsMock.mockResolvedValue({ by_tag: [] })
    const rep2 = {
      id: "rep-2",
      title: "阶段学习报告",
      created_at: "2026-12-07T08:23:00",
      content_md: "# 学习分析报告\n\n这些 Tag 与《高等数学 18 讲》高度相关，建议优先补读文档并建立术语卡。",
    }
    const rep1 = {
      id: "rep-1",
      title: "阶段学习报告（旧）",
      created_at: "2026-12-01T09:00:00",
      content_md: "旧报告内容",
    }
    listReportsMock.mockResolvedValue({ reports: [rep2, rep1], total: 2 })
    getLatestReportMock.mockResolvedValue(rep2)
    getReportMock.mockResolvedValue(rep2)
    listAchievementsMock.mockResolvedValue({ achievements: [] })

    render(
      <MemoryRouter initialEntries={["/analytics"]}>
        <LearningAnalyticsPage />
      </MemoryRouter>,
    )

    expect(await screen.findByText("学习分析报告")).toBeInTheDocument()
    expect(screen.getByText("2 个版本")).toBeInTheDocument()
    expect(
      screen.getByText("这些 Tag 与《高等数学 18 讲》高度相关，建议优先补读文档并建立术语卡。"),
    ).toBeInTheDocument()
    const fullReportLink = screen.getByRole("link", { name: /查看完整报告/ })
    expect(fullReportLink).toHaveAttribute("href", "/analytics/report")
  })
})
