import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter } from "react-router-dom"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  sidebarCollapsed: false,
  toggleSidebar: vi.fn(),
  setMobileMenuOpen: vi.fn(),
  resolvedTheme: "light" as "light" | "dark",
  setTheme: vi.fn(),
}))

vi.mock("@/context/UIContext", () => ({
  useUI: () => ({
    sidebarCollapsed: mocks.sidebarCollapsed,
    toggleSidebar: mocks.toggleSidebar,
    setMobileMenuOpen: mocks.setMobileMenuOpen,
  }),
}))

vi.mock("next-themes", () => ({
  useTheme: () => ({
    resolvedTheme: mocks.resolvedTheme,
    setTheme: mocks.setTheme,
  }),
}))

vi.mock("@/context/TinaCrisisContext", () => ({
  useTinaCrisis: () => ({
    active: false,
    escaping: false,
    deleted: new Set<string>(),
    hideControl: vi.fn(),
    startEscape: vi.fn(),
  }),
}))

vi.mock("./CloudSyncPill", () => ({
  CloudSyncPill: () => <div data-testid="cloud-sync-pill" />,
}))

vi.mock("./TinaFireworks", () => ({
  TinaFireworks: () => null,
}))

import { Sidebar } from "./Sidebar"

function renderSidebar(route = "/") {
  return render(
    <MemoryRouter initialEntries={[route]}>
      <Sidebar />
    </MemoryRouter>,
  )
}

describe("Sidebar · 1:1 外部端结构与交互", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.sidebarCollapsed = false
    mocks.resolvedTheme = "light"
  })

  it("在侧栏头部内置圆形折叠/展开按钮，点击触发 toggleSidebar", async () => {
    const user = userEvent.setup()
    renderSidebar("/")

    const collapseBtn = screen.getByRole("button", { name: "折叠侧边栏" })
    await user.click(collapseBtn)
    expect(mocks.toggleSidebar).toHaveBeenCalledTimes(1)
  })

  it("保留本地端全部导航入口，并将当前激活项标记为 aria-current=page 且使用纯白浮卡样式", () => {
    renderSidebar("/")

    const homeLink = screen.getByRole("link", { name: "首页" })
    expect(homeLink).toHaveAttribute("aria-current", "page")
    expect(homeLink.className).toContain("bg-surface")
    expect(homeLink.className).toContain("shadow-sm")
    expect(homeLink.className).toContain("rounded-xl")

    for (const label of ["Tina", "笔记", "学习", "资料", "任务", "英语卷子", "进度", "插件", "设置"]) {
      expect(screen.getByRole("link", { name: label })).toBeInTheDocument()
    }
  })

  it("底部快捷明暗切换按钮可在亮/暗模式间切换", async () => {
    const user = userEvent.setup()
    renderSidebar("/")

    const toggle = screen.getByRole("button", { name: "切换到深色模式" })
    await user.click(toggle)
    expect(mocks.setTheme).toHaveBeenCalledWith("dark")
  })
})
