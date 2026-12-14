import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter } from "react-router-dom"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  sidebarCollapsed: false,
  toggleSidebar: vi.fn(),
  setSidebarCollapsed: vi.fn(),
  setMobileMenuOpen: vi.fn(),
  tinaOpen: false,
  toggleTina: vi.fn(),
  resolvedTheme: "light" as "light" | "dark",
  setTheme: vi.fn(),
}))

vi.mock("@/context/UIContext", () => ({
  useUI: () => ({
    sidebarCollapsed: mocks.sidebarCollapsed,
    toggleSidebar: mocks.toggleSidebar,
    setSidebarCollapsed: mocks.setSidebarCollapsed,
    setMobileMenuOpen: mocks.setMobileMenuOpen,
    tinaOpen: mocks.tinaOpen,
    toggleTina: mocks.toggleTina,
  }),
}))

vi.mock("next-themes", () => ({
  useTheme: () => ({
    resolvedTheme: mocks.resolvedTheme,
    setTheme: mocks.setTheme,
  }),
}))

vi.mock("./CloudSyncPill", () => ({
  CloudSyncPill: () => <div data-testid="cloud-sync-pill" />,
}))

import { Sidebar } from "./Sidebar"

function renderSidebar(route = "/") {
  return render(
    <MemoryRouter initialEntries={[route]}>
      <Sidebar />
    </MemoryRouter>,
  )
}

describe("Sidebar · 方案 C 无框 5 主入口冻结规范（02.05.02 / 02.05.03）", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.sidebarCollapsed = false
    mocks.tinaOpen = false
    mocks.resolvedTheme = "light"
  })

  it("在侧栏头部内置 10px 圆角折叠按钮，点击触发 toggleSidebar", async () => {
    const user = userEvent.setup()
    renderSidebar("/")

    const collapseBtn = screen.getByRole("button", { name: "折叠侧边栏" })
    expect(collapseBtn.className).toContain("rounded-[10px]")
    await user.click(collapseBtn)
    expect(mocks.toggleSidebar).toHaveBeenCalledTimes(1)
  })

  it("收敛为 5 大核心主入口，激活项标记 aria-current=page 且无阴影灰底", () => {
    renderSidebar("/")

    const todayLink = screen.getByRole("link", { name: "今日" })
    expect(todayLink).toHaveAttribute("aria-current", "page")
    expect(todayLink.className).toContain("bg-active-nav")
    expect(todayLink.className).toContain("rounded-[10px]")
    expect(todayLink.className).not.toContain("shadow-sm")

    for (const label of ["今日", "资料", "刷题", "笔记", "学情", "设置"]) {
      expect(screen.getByRole("link", { name: label })).toBeInTheDocument()
    }
    // 绝不出现「与」字拼接入口，且插件已收纳至设置→高级
    expect(screen.queryByRole("link", { name: /与/ })).toBeNull()
    expect(screen.queryByRole("link", { name: "插件" })).toBeNull()
  })

  it("提供全局 Tina 伴读栏一键展开按钮（Ctrl+J）且无烟花彩蛋", async () => {
    const user = userEvent.setup()
    renderSidebar("/")

    const tinaBtn = screen.getByRole("button", { name: "Tina 伴读" })
    await user.hover(tinaBtn)
    expect(document.querySelector("canvas")).toBeNull()
    await user.click(tinaBtn)
    expect(mocks.toggleTina).toHaveBeenCalledTimes(1)
  })

  it("单对话流铁律：在 /tina 主对话页隐藏侧栏重复的 Tina 伴读按钮", () => {
    renderSidebar("/tina")
    expect(screen.queryByRole("button", { name: "Tina 伴读" })).toBeNull()
  })

  it("底部快捷明暗切换按钮可在亮/暗模式间切换", async () => {
    const user = userEvent.setup()
    renderSidebar("/")

    const toggle = screen.getByRole("button", { name: "切换到深色模式" })
    expect(toggle.className).toContain("rounded-[10px]")
    await user.click(toggle)
    expect(mocks.setTheme).toHaveBeenCalledWith("dark")
  })
})
