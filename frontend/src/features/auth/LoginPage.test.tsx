import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter, Route, Routes } from "react-router-dom"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { LoginPage } from "./LoginPage"

/**
 * 登录页的**移动端**行为防回归。
 *
 * 这页是手机上的第一屏，但它的坑全都不是"看渲染对不对"能发现的：
 *  - iOS 在 <16px 的输入框聚焦时会**自动放大页面**（且不还原）；
 *  - 移动键盘默认首字母大写 / 自动纠错 → 用户名被改成 Wangchuri 之类；
 *  - viewport-fit=cover 下不给安全区，logo 顶到刘海、按钮压在手势条上；
 *  - 固定高度 + 父级居中，软键盘弹出时按钮被盖住且**滚不到**。
 * 所以这里直接断言类名/属性/内联样式。
 *
 * 另外覆盖「本地账号 / 云端账号」两个 Tab：云端走 zhixu 代理登录。
 */
const loginMock = vi.fn()
const setupMock = vi.fn()
const refreshAuthMock = vi.fn()
const zhixuStatusMock = vi.fn()
const zhixuLoginMock = vi.fn()

vi.mock("@/lib/api", () => ({
  isServerConfigured: () => true,
  authApi: {
    zhixuStatus: (...args: unknown[]) => zhixuStatusMock(...args),
    zhixuLogin: (...args: unknown[]) => zhixuLoginMock(...args),
  },
}))

vi.mock("@/context/AuthContext", () => ({
  useAuth: () => ({
    authPhase: "need_login",
    login: loginMock,
    setupAccount: setupMock,
    refreshAuth: refreshAuthMock,
  }),
}))

function renderLogin() {
  return render(
    <MemoryRouter initialEntries={["/login"]}>
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="/register" element={<div>注册页</div>} />
        <Route path="/" element={<div>首页</div>} />
      </Routes>
    </MemoryRouter>,
  )
}

describe("登录页（移动端）", () => {
  beforeEach(() => {
    loginMock.mockReset()
    setupMock.mockReset()
    refreshAuthMock.mockReset()
    zhixuStatusMock.mockReset()
    zhixuLoginMock.mockReset()
    zhixuStatusMock.mockResolvedValue({
      configured: true,
      base_url: "http://127.0.0.1:8765",
      logged_in: false,
      email: null,
    })
    refreshAuthMock.mockResolvedValue("authed")
  })

  it("输入框字号 ≥16px：否则 iOS 聚焦时会自动放大整页", () => {
    renderLogin()
    const username = screen.getByPlaceholderText("用户名")
    const password = screen.getByPlaceholderText("密码")
    for (const input of [username, password]) {
      expect(input.className).toContain("text-[16px]")
    }
    // 桌面端维持原来的 15px
    expect(username.className).toContain("sm:text-body")
  })

  it("输入框在手机上是 48px 高（手指点得动）", () => {
    renderLogin()
    expect(screen.getByPlaceholderText("用户名").className).toContain("h-12")
  })

  it("用户名不自动大写 / 不自动纠错；用对自动填充与回车键", () => {
    renderLogin()
    const username = screen.getByPlaceholderText("用户名")
    expect(username.getAttribute("autocapitalize")).toBe("none")
    expect(username.getAttribute("autocorrect")).toBe("off")
    expect(username.getAttribute("spellcheck")).toBe("false")
    expect(username.getAttribute("autocomplete")).toBe("username")
    expect(username.getAttribute("enterkeyhint")).toBe("next")

    const password = screen.getByPlaceholderText("密码")
    expect(password.getAttribute("autocomplete")).toBe("current-password")
    expect(password.getAttribute("enterkeyhint")).toBe("go") // 键盘上直接是"进入"
  })

  it("容器用 dvh + 滚动 + 安全区，键盘弹出时按钮还能滚到", () => {
    const { container } = renderLogin()
    const root = container.firstElementChild as HTMLElement
    expect(root.className).toContain("min-h-dvh")
    expect(root.className).toContain("overflow-y-auto")
    expect(root.style.paddingTop).toContain("env(safe-area-inset-top)")
    expect(root.style.paddingBottom).toContain("env(safe-area-inset-bottom)")
  })

  it("主按钮是 submit（手机上按键盘「进入」能提交）", () => {
    renderLogin()
    expect(screen.getByRole("button", { name: /登录/ }).getAttribute("type")).toBe("submit")
  })

  it("有「本地账号 / 云端账号」两个 Tab，默认本地", () => {
    renderLogin()
    expect(screen.getByRole("tab", { name: "本地账号" }).getAttribute("aria-selected")).toBe("true")
    expect(screen.getByRole("tab", { name: "云端账号" }).getAttribute("aria-selected")).toBe("false")
    expect(screen.getByPlaceholderText("用户名")).toBeInTheDocument()
  })

  it("切到云端 Tab：邮箱 + 密码 + 服务器地址（只读展示）+ 注册入口", async () => {
    const user = userEvent.setup()
    renderLogin()
    await user.click(screen.getByRole("tab", { name: "云端账号" }))

    expect(screen.getByPlaceholderText("邮箱")).toBeInTheDocument()
    expect(screen.getByPlaceholderText("密码")).toBeInTheDocument()
    await waitFor(() =>
      expect(screen.getByLabelText("服务器地址")).toHaveValue("http://127.0.0.1:8765"),
    )
    expect(screen.getByLabelText("服务器地址")).toHaveAttribute("readonly")
    expect(screen.getByRole("link", { name: "注册" })).toHaveAttribute("href", "/register")
  })

  it("云端登录：调 zhixuLogin（邮箱当用户名）→ refreshAuth → 回首页", async () => {
    const user = userEvent.setup()
    zhixuLoginMock.mockResolvedValue({ ok: true })
    renderLogin()
    await user.click(screen.getByRole("tab", { name: "云端账号" }))
    await user.type(screen.getByPlaceholderText("邮箱"), "a@b.com")
    await user.type(screen.getByPlaceholderText("密码"), "secret123")
    await user.click(screen.getByRole("button", { name: /登录/ }))

    await waitFor(() =>
      expect(zhixuLoginMock).toHaveBeenCalledWith({ username: "a@b.com", password: "secret123" }),
    )
    expect(refreshAuthMock).toHaveBeenCalled()
    expect(await screen.findByText("首页")).toBeInTheDocument()
    // 云端登录不该走本地 /auth/login
    expect(loginMock).not.toHaveBeenCalled()
  })

  it("云端登录失败：错误信息就地显示，不跳转", async () => {
    const user = userEvent.setup()
    zhixuLoginMock.mockRejectedValue(new Error("邮箱或密码错误"))
    renderLogin()
    await user.click(screen.getByRole("tab", { name: "云端账号" }))
    await user.type(screen.getByPlaceholderText("邮箱"), "a@b.com")
    await user.type(screen.getByPlaceholderText("密码"), "wrong")
    await user.click(screen.getByRole("button", { name: /登录/ }))

    expect(await screen.findByText("邮箱或密码错误")).toBeInTheDocument()
    expect(screen.queryByText("首页")).not.toBeInTheDocument()
  })

  it("邮箱格式不对时不发请求", async () => {
    const user = userEvent.setup()
    renderLogin()
    await user.click(screen.getByRole("tab", { name: "云端账号" }))
    await user.type(screen.getByPlaceholderText("邮箱"), "not-an-email")
    await user.type(screen.getByPlaceholderText("密码"), "secret123")
    await user.click(screen.getByRole("button", { name: /登录/ }))

    expect(await screen.findByText("邮箱格式不对")).toBeInTheDocument()
    expect(zhixuLoginMock).not.toHaveBeenCalled()
  })
})
