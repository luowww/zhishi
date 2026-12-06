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
vi.mock("./MobileTabBar", () => ({ MobileTabBar: () => <nav data-testid="mobile-tab-bar" /> }))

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

describe("T5 · AppShell 沉浸页底栏隐藏、软键盘避让与安全区兜底", () => {
  beforeEach(() => {
    mocks.keyboardInset = 0
  })

  it("普通页面显示底部 MobileTabBar", () => {
    renderShell("/")
    expect(screen.getByTestId("mobile-tab-bar")).toBeInTheDocument()
  })

  it("沉浸路由（/quiz/session）自动隐藏 MobileTabBar 并为 <main> 保留底部安全区兜底", () => {
    renderShell("/quiz/session")
    expect(screen.queryByTestId("mobile-tab-bar")).toBeNull()
    const main = screen.getByRole("main")
    expect(main.className).toContain("safe-area-inset-bottom")
  })

  it("软键盘弹起（keyboardInset > 80）时自动隐藏 MobileTabBar 并垫高底部避让键盘", () => {
    mocks.keyboardInset = 280
    renderShell("/")
    expect(screen.queryByTestId("mobile-tab-bar")).toBeNull()
    const main = screen.getByRole("main")
    expect(main.style.paddingBottom).toBe("280px")
  })
})
