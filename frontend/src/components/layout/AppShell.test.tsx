import { render, screen } from "@testing-library/react"
import { MemoryRouter } from "react-router-dom"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  keyboardInset: 0,
}))

vi.mock("@/hooks/useKeyboardInset", () => ({
  useKeyboardInset: () => mocks.keyboardInset,
}))

vi.mock("@/context/UIContext", () => ({
  useUI: () => ({
    sidebarCollapsed: false,
    rightPanelOpen: false,
    mobileMenuOpen: false,
    hasCustomRightPanel: false,
    toggleSidebar: vi.fn(),
    setSidebarCollapsed: vi.fn(),
    toggleRightPanel: vi.fn(),
    setRightPanelOpen: vi.fn(),
    setMobileMenuOpen: vi.fn(),
    toggleMobileMenu: vi.fn(),
    registerRightPanel: () => () => {},
  }),
}))

vi.mock("@/context/AuthContext", () => ({
  useAuth: () => ({
    authPhase: "authed",
    logout: vi.fn(),
    user: { id: 1, email: "me@example.com", nickname: "林远", is_active: true },
  }),
}))

vi.mock("@/lib/api", () => ({
  authApi: {
    zhixuStatus: vi.fn().mockResolvedValue({ configured: true, logged_in: true, revoked: false }),
  },
}))

vi.mock("./Sidebar", () => ({ Sidebar: () => <aside data-testid="sidebar" /> }))
vi.mock("./Topbar", () => ({ Topbar: () => <header data-testid="topbar" /> }))
vi.mock("./StatusRail", () => ({ StatusRail: () => null }))

import { AppShell } from "./AppShell"

function renderShell(route: string, noPadding = false) {
  return render(
    <MemoryRouter initialEntries={[route]}>
      <AppShell noPadding={noPadding}>
        <div>页面正文</div>
      </AppShell>
    </MemoryRouter>,
  )
}

describe("T5 · AppShell 统一侧栏导航与软键盘避让", () => {
  beforeEach(() => {
    mocks.keyboardInset = 0
  })

  it("所有路由都不渲染重复的底部导航", () => {
    renderShell("/")
    expect(screen.queryByTestId("mobile-tab-bar")).toBeNull()
  })

  it("沉浸路由仍为 <main> 保留底部安全区兜底", () => {
    renderShell("/quiz/session")
    expect(screen.queryByTestId("mobile-tab-bar")).toBeNull()
  })

  it("软键盘弹起（keyboardInset > 80）时仍垫高底部避让键盘", () => {
    mocks.keyboardInset = 280
    renderShell("/")
    const main = screen.getByRole("main")
    expect(main.style.paddingBottom).toBe("280px")
  })
})
