import { render, screen } from "@testing-library/react"
import { MemoryRouter } from "react-router-dom"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  checkServer: vi.fn(),
  authPhase: "unknown" as "unknown" | "need_setup" | "need_login" | "authed",
  isServerConfigured: vi.fn(() => true),
}))

vi.mock("@/context/AuthContext", () => ({
  useAuth: () => ({
    checkServer: mocks.checkServer,
    authPhase: mocks.authPhase,
  }),
}))

vi.mock("@/lib/api", () => ({
  isServerConfigured: () => mocks.isServerConfigured(),
}))

vi.mock("@/features/dashboard/DashboardPage", () => ({
  DashboardPage: () => <div data-testid="dashboard-page">Dashboard</div>,
}))

import { AppRoutes } from "./index"

describe("RequireServer 路由守卫防死卡回归", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.isServerConfigured.mockReturnValue(true)
  })

  it("后端离线（checkServer 返回 false）且 authPhase 仍为 unknown 时，应立即显示「无法连接服务器」而非永久卡在检测中", async () => {
    mocks.authPhase = "unknown"
    mocks.checkServer.mockResolvedValue(false)

    render(
      <MemoryRouter initialEntries={["/"]}>
        <AppRoutes />
      </MemoryRouter>,
    )

    expect(await screen.findByText("无法连接服务器")).toBeInTheDocument()
    expect(screen.queryByText("正在检测服务器连接...")).toBeNull()
  })

  it("后端连通且已完成认证时正常渲染首页", async () => {
    mocks.authPhase = "authed"
    mocks.checkServer.mockResolvedValue(true)

    render(
      <MemoryRouter initialEntries={["/"]}>
        <AppRoutes />
      </MemoryRouter>,
    )

    expect(await screen.findByTestId("dashboard-page")).toBeInTheDocument()
  })
})
