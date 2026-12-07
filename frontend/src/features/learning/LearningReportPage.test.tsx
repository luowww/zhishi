import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter, Route, Routes } from "react-router-dom"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { LearningReportPage } from "./LearningReportPage"

const listReportsMock = vi.fn()
const getLatestReportMock = vi.fn()
const getReportMock = vi.fn()
const generateReportMock = vi.fn()
const getActiveSessionMock = vi.fn()
const startTargetedMock = vi.fn()

vi.mock("@/components/layout/AppShell", () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

vi.mock("@/lib/api", () => ({
  reportsApi: {
    list: (...args: unknown[]) => listReportsMock(...args),
    getLatest: (...args: unknown[]) => getLatestReportMock(...args),
    get: (...args: unknown[]) => getReportMock(...args),
    generate: (...args: unknown[]) => generateReportMock(...args),
  },
  trainingApi: {
    getActiveSession: (...args: unknown[]) => getActiveSessionMock(...args),
    startTargeted: (...args: unknown[]) => startTargetedMock(...args),
  },
}))

const reportNew = {
  id: "rep-2",
  title: "阶段学习报告 · 12 月第 2 周",
  created_at: "2026-12-07T08:23:00",
  content_md: "# 阶段学习报告\n\n最新报告正文内容，重点补齐中值定理前置断点。",
}

const reportOld = {
  id: "rep-1",
  title: "阶段学习报告 · 12 月第 1 周",
  created_at: "2026-12-01T09:00:00",
  content_md: "# 阶段学习报告\n\n历史版本正文内容，重点巩固等价无穷小替换。",
}

describe("LearningReportPage · 学习报告二级页", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    getActiveSessionMock.mockResolvedValue(null)
  })

  it("渲染完整报告正文，支持展开历史版次面板切换版本并回到最新", async () => {
    const user = userEvent.setup()
    listReportsMock.mockResolvedValue({ reports: [reportNew, reportOld], total: 2 })
    getLatestReportMock.mockResolvedValue(reportNew)
    getReportMock.mockImplementation(async (id: string) =>
      id === "rep-1" ? reportOld : reportNew,
    )

    render(
      <MemoryRouter initialEntries={["/analytics/report"]}>
        <Routes>
          <Route path="/analytics/report" element={<LearningReportPage />} />
          <Route path="/analytics/report/:reportId" element={<LearningReportPage />} />
        </Routes>
      </MemoryRouter>,
    )

    expect(await screen.findByText(/最新报告正文内容/)).toBeInTheDocument()
    const historyBtn = screen.getByRole("button", { name: /历史报告 2/ })
    await user.click(historyBtn)

    expect(screen.getByText("共 2 份，从新到旧")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: /阶段学习报告 · 12 月第 1 周/ }))

    expect(await screen.findByText(/历史版本正文内容/)).toBeInTheDocument()
    expect(screen.getByText("历史版本")).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "回到最新" }))
    expect(await screen.findByText(/最新报告正文内容/)).toBeInTheDocument()
  })

  it("无报告时展示空态并允许直接生成学习报告", async () => {
    listReportsMock.mockResolvedValue({ reports: [], total: 0 })
    getLatestReportMock.mockResolvedValue(null)

    render(
      <MemoryRouter initialEntries={["/analytics/report"]}>
        <Routes>
          <Route path="/analytics/report" element={<LearningReportPage />} />
          <Route path="/analytics/report/:reportId" element={<LearningReportPage />} />
        </Routes>
      </MemoryRouter>,
    )

    expect(await screen.findByText("还没有学习报告")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "生成学习报告" })).toBeInTheDocument()
  })

  it("切换历史报告时立即清除旧报告的 activeSession 避免误点进入旧训练", async () => {
    const user = userEvent.setup()
    listReportsMock.mockResolvedValue({ reports: [reportNew, reportOld], total: 2 })
    getLatestReportMock.mockResolvedValue(reportNew)
    getReportMock.mockImplementation(async (id: string) =>
      id === "rep-1" ? reportOld : reportNew,
    )
    let resolveOldSession!: (v: null) => void
    getActiveSessionMock.mockImplementation((reportId: string) => {
      if (reportId === "rep-2") {
        return Promise.resolve({ id: "sess-2", report_id: "rep-2", status: "active" })
      }
      return new Promise<null>((resolve) => {
        resolveOldSession = resolve
      })
    })

    render(
      <MemoryRouter initialEntries={["/analytics/report/rep-2"]}>
        <Routes>
          <Route path="/analytics/report" element={<LearningReportPage />} />
          <Route path="/analytics/report/:reportId" element={<LearningReportPage />} />
        </Routes>
      </MemoryRouter>,
    )

    expect(await screen.findByRole("button", { name: /继续训练/ })).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: /历史报告 2/ }))
    await user.click(screen.getByRole("button", { name: /阶段学习报告 · 12 月第 1 周/ }))

    expect(await screen.findByText(/历史版本正文内容/)).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /继续训练/ })).not.toBeInTheDocument()
    resolveOldSession(null)
  })
})
