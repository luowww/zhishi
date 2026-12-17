import { fireEvent, render, screen } from "@testing-library/react"
import { MemoryRouter, useNavigate } from "react-router-dom"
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
    mobileMenuOpen: false,
    tinaOpen: false,
    tinaContextLabel: null,
    tinaPendingPrompt: null,
    tinaCameraPending: false,
    toggleSidebar: vi.fn(),
    setSidebarCollapsed: vi.fn(),
    setMobileMenuOpen: vi.fn(),
    toggleMobileMenu: vi.fn(),
    toggleTina: vi.fn(),
    setTinaOpen: vi.fn(),
    setTinaContextLabel: vi.fn(),
    setTinaContextPath: vi.fn(),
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
vi.mock("@/features/calendar/MorningRolloverModal", () => ({ MorningRolloverModal: () => <div data-testid="morning-rollover" /> }))
vi.mock("./TinaCompanionRail", () => ({
  TinaCompanionRail: () => <aside data-testid="tina-companion-rail" />,
}))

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
  it("mounts the morning reminder on the study calendar", () => {
    renderShell("/calendar")
    expect(screen.getByTestId("morning-rollover")).toBeInTheDocument()
  })

  it.each(["/quiz/session", "/companion/doc/book", "/login", "/register", "/onboarding", "/setup"])("keeps %s free of morning reminders", (route) => {
    renderShell(route)
    expect(screen.queryByTestId("morning-rollover")).toBeNull()
  })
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

  it("资料伴读隐藏移动底部导航和全局 Tina 伴读栏", () => {
    renderShell("/companion/doc/demo")
    expect(screen.queryByTestId("mobile-tab-bar")).not.toBeInTheDocument()
    expect(screen.queryByTestId("tina-companion-rail")).not.toBeInTheDocument()
  })

  it("单对话流铁律：在 /tina 与 /quiz/session 页面不挂载全局 Tina 伴读栏", () => {
    const { unmount } = renderShell("/tina")
    expect(screen.queryByTestId("tina-companion-rail")).toBeNull()
    unmount()

    renderShell("/quiz/session")
    expect(screen.queryByTestId("tina-companion-rail")).toBeNull()
  })

  it.each(["/quiz/question/q1", "/study/chapter/p1", "/training/targeted/session/s1"])("%s 只保留页面自己的 Tina", (route) => {
    renderShell(route)
    expect(screen.queryByTestId("tina-companion-rail")).toBeNull()
  })

  it("常规页面挂载全局 Tina 伴读栏占位", () => {
    renderShell("/library")
    expect(screen.getByTestId("tina-companion-rail")).toBeInTheDocument()
  })

  it("路径切换保留正文节点，查询参数变化不重播动效", () => {
    function Page() {
      const navigate = useNavigate()
      return (
        <AppShell>
          <input aria-label="草稿" />
          <button onClick={() => navigate("/library/d1")}>打开资料</button>
          <button onClick={() => navigate("?page=2")}>翻页</button>
        </AppShell>
      )
    }

    render(<MemoryRouter initialEntries={["/library"]}><Page /></MemoryRouter>)
    const draft = screen.getByRole("textbox", { name: "草稿" })
    const wrapper = draft.closest(".route-motion-content")
    if (!wrapper) throw new Error("缺少页面动效容器")
    fireEvent.change(draft, { target: { value: "待保存内容" } })

    fireEvent.click(screen.getByRole("button", { name: "打开资料" }))
    expect(screen.getByRole("textbox", { name: "草稿" })).toBe(draft)
    expect(draft).toHaveValue("待保存内容")
    expect(wrapper).toHaveClass("animate-page-push")

    fireEvent.animationEnd(wrapper)
    fireEvent.click(screen.getByRole("button", { name: "翻页" }))
    expect(screen.getByRole("textbox", { name: "草稿" })).toBe(draft)
    expect(wrapper).not.toHaveClass("animate-page-push")
  })

  it.each(["/library/d1", "/quiz/doc/d1", "/quiz/question/q1"])("%s 在移动端归入资料", (route) => {
    renderShell(route)
    expect(screen.getByRole("button", { name: "资料" })).toHaveAttribute("aria-current", "page")
    const companion = screen.getByRole("button", { name: "伴读" })
    expect(companion).toHaveAttribute("aria-haspopup", "dialog")
    expect(companion).toHaveAttribute("aria-expanded", "false")
    expect(companion).not.toHaveAttribute("aria-current")
  })

  it("软键盘弹起（keyboardInset > 80）时隐藏底栏并垫高底部避让键盘", () => {
    mocks.keyboardInset = 280
    renderShell("/")
    expect(screen.queryByTestId("mobile-tab-bar")).toBeNull()
    const main = screen.getByRole("main")
    expect(main.style.paddingBottom).toBe("280px")
  })
})
