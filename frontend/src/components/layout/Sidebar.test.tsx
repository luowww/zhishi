import { act, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter } from "react-router-dom"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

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

vi.mock("@/features/settings/pluginNavCache", () => ({
  getCachedPluginNav: () => null,
  refreshPluginNav: vi.fn().mockResolvedValue({ items: [], total: 0 }),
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

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("在侧栏头部内置 10px 圆角折叠按钮，点击触发 toggleSidebar", async () => {
    const user = userEvent.setup()
    renderSidebar("/")

    const collapseBtn = screen.getByRole("button", { name: "折叠侧边栏" })
    expect(collapseBtn.className).toContain("rounded-[10px]")
    await user.click(collapseBtn)
    expect(mocks.toggleSidebar).toHaveBeenCalledTimes(1)
  })

  it("Electron 由窗口标题栏提供侧栏折叠入口", () => {
    vi.stubGlobal("zhishi", { isElectron: true })
    renderSidebar()

    expect(screen.queryByRole("button", { name: "折叠侧边栏" })).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "导入资料" })).toBeInTheDocument()
  })

  it("收敛为 6 个纯 2 字主入口（含插件），激活项标记 aria-current=page 且无阴影灰底", () => {
    renderSidebar("/")

    const todayLink = screen.getByRole("link", { name: "今日" })
    expect(todayLink).toHaveAttribute("aria-current", "page")
    expect(todayLink.className).toContain("bg-active-nav")
    expect(todayLink.className).toContain("rounded-[10px]")
    expect(todayLink.className).not.toContain("shadow-sm")

    for (const label of ["今日", "资料", "刷题", "笔记", "学情", "插件"]) {
      expect(screen.getByRole("link", { name: label })).toBeInTheDocument()
    }
    // 绝不出现「与」字拼接入口，也不在底栏重复堆叠裸齿轮设置/裸月亮按钮
    expect(screen.queryByRole("link", { name: /与/ })).toBeNull()
    expect(screen.queryByRole("link", { name: "设置" })).toBeNull()
    expect(screen.queryByRole("button", { name: "切换到深色模式" })).toBeNull()
  })

  it("左侧栏不再重复渲染 Tina 伴读按钮（统一收口在右上角与 Ctrl+J）", () => {
    renderSidebar("/")
    expect(screen.queryByRole("button", { name: "Tina 伴读" })).toBeNull()
    expect(document.querySelector("canvas")).toBeNull()
  })

  it.each(["/calendar", "/tasks"])("%s 仍属于今日导航", async (route) => {
    await act(async () => { renderSidebar(route) })
    expect(screen.getByRole("link", { name: "今日" })).toHaveAttribute("aria-current", "page")
  })

  it("Tina 工作区不激活今日导航", async () => {
    await act(async () => { renderSidebar("/tina") })
    const todayLink = screen.getByRole("link", { name: "今日" })
    expect(todayLink).not.toHaveAttribute("aria-current")
    expect(todayLink).not.toHaveClass("bg-active-nav")
  })

  it("底部收敛为单一账号与同步菜单入口，不再常驻明暗切换与重复设置齿轮", () => {
    renderSidebar("/")
    expect(screen.getByTestId("cloud-sync-pill")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /深色模式|浅色模式/ })).toBeNull()
    expect(screen.queryByRole("link", { name: "设置" })).toBeNull()
  })
})
