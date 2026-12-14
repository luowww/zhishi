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
    tinaOpen: false,
    tinaContextLabel: null,
    tinaPendingPrompt: null,
    tinaCameraPending: false,
    toggleSidebar: vi.fn(),
    setSidebarCollapsed: vi.fn(),
    toggleRightPanel: vi.fn(),
    setRightPanelOpen: vi.fn(),
    setMobileMenuOpen: vi.fn(),
    toggleMobileMenu: vi.fn(),
    registerRightPanel: () => () => {},
    toggleTina: vi.fn(),
    setTinaOpen: vi.fn(),
    setTinaContextLabel: vi.fn(),
    openTinaWithPrompt: vi.fn(),
    consumeTinaPrompt: vi.fn(),
    openTinaCamera: vi.fn(),
    consumeTinaCamera: vi.fn(),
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
vi.mock("./TinaCompanionRail", () => ({ TinaCompanionRail: () => null }))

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

describe("AppShell · 双端无框壳层与移动端 iOS 26 悬浮导航", () => {
  beforeEach(() => {
    mocks.keyboardInset = 0
  })

  it("常规主路由渲染原生 iOS 26 底部悬浮导航双岛", () => {
    renderShell("/")
    expect(screen.getByTestId("mobile-tab-bar")).toBeInTheDocument()
  })

  it("沉浸式刷题路由自动隐藏底部导航，保留底部安全区", () => {
    renderShell("/quiz/session")
    expect(screen.queryByTestId("mobile-tab-bar")).toBeNull()
  })

  it("软键盘弹起（keyboardInset > 80）时隐藏底栏并垫高底部避让键盘", () => {
    mocks.keyboardInset = 280
    renderShell("/")
    expect(screen.queryByTestId("mobile-tab-bar")).toBeNull()
    const main = screen.getByRole("main")
    expect(main.style.paddingBottom).toBe("280px")
  })
})
