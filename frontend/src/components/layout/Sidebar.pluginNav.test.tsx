import { render, screen } from "@testing-library/react"
import { MemoryRouter } from "react-router-dom"
import { describe, expect, it, vi } from "vitest"

vi.mock("@/context/UIContext", () => ({
  useUI: () => ({
    sidebarCollapsed: false,
    toggleSidebar: vi.fn(),
    setSidebarCollapsed: vi.fn(),
    setMobileMenuOpen: vi.fn(),
    tinaOpen: false,
    toggleTina: vi.fn(),
  }),
}))

vi.mock("next-themes", () => ({
  useTheme: () => ({ resolvedTheme: "light", setTheme: vi.fn() }),
}))

vi.mock("./CloudSyncPill", () => ({
  CloudSyncPill: () => <div data-testid="cloud-sync-pill" />,
}))

import { Sidebar } from "./Sidebar"

describe("Sidebar · 02.05.02 插件收纳隔离约束", () => {
  it("一级侧栏不再渲染插件分组或插件运维入口（已统一收纳进设置页）", () => {
    render(
      <MemoryRouter initialEntries={["/"]}>
        <Sidebar />
      </MemoryRouter>,
    )

    expect(screen.queryByText("插件页面")).toBeNull()
    expect(screen.queryByRole("link", { name: "插件" })).toBeNull()
    expect(screen.getByRole("link", { name: "设置" })).toBeInTheDocument()
  })
})
