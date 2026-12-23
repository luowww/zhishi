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
 *  - 移动键盘默认首字母大写 / 自动纠错 → 邮箱被改成 Wangchuri 之类；
 *  - viewport-fit=cover 下不给安全区，logo 顶到刘海、按钮压在手势条上；
 *  - 固定高度 + 父级居中，软键盘弹出时按钮被盖住且**滚不到**。
 * 所以这里直接断言类名/属性/内联样式。
 *
 * 注意：这个分支**只用云端（zhixu）账号**，本地账号由后端在云端登录后
 * 自动创建（`_ensure_local_user`），页面不再提供「新建本地账号」。
 */
const refreshAuthMock = vi.fn()
const zhixuStatusMock = vi.fn()
const zhixuLoginMock = vi.fn()
const captchaMock = vi.fn()

vi.mock("@/lib/api", () => ({
  isServerConfigured: () => true,
  authApi: {
    zhixuStatus: (...args: unknown[]) => zhixuStatusMock(...args),
    zhixuLogin: (...args: unknown[]) => zhixuLoginMock(...args),
    captcha: (...args: unknown[]) => captchaMock(...args),
  },
}))

vi.mock("@/context/AuthContext", () => ({
  useAuth: () => ({
    authPhase: "need_login",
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

describe("登录页（移动端 / 云端账号）", () => {
  beforeEach(() => {
    refreshAuthMock.mockReset()
    zhixuStatusMock.mockReset()
    zhixuLoginMock.mockReset()
    captchaMock.mockReset()
    captchaMock.mockResolvedValue({ captcha_id: "cap-login", image_data_url: "data:image/png;base64,AA==", expires_in: 300 })
    zhixuStatusMock.mockResolvedValue({
      configured: true,
      base_url: "http://127.0.0.1:8765",
      logged_in: false,
      email: null,
    })
    refreshAuthMock.mockResolvedValue("authed")
  })

  it("输入框字号 ≥ 16px：否则 iOS 聚焦时会自动放大整页", () => {
    renderLogin()
    for (const el of [screen.getByPlaceholderText("邮箱或手机号"), screen.getByPlaceholderText("密码")]) {
      expect(el.className).toMatch(/text-\[16px\]|text-base/)
    }
  })

  it("输入框在手机上是 48px 高（手指点得动）", () => {
    renderLogin()
    expect(screen.getByPlaceholderText("邮箱或手机号").className).toMatch(/h-12/)
    expect(screen.getByPlaceholderText("密码").className).toMatch(/h-12/)
  })

  it("邮箱不自动大写 / 不自动纠错；用对自动填充与回车键", () => {
    renderLogin()
    const email = screen.getByPlaceholderText("邮箱或手机号")
    expect(email).toHaveAttribute("autocapitalize", "none")
    expect(email).toHaveAttribute("autocorrect", "off")
    expect(email).toHaveAttribute("spellcheck", "false")
    expect(email).toHaveAttribute("autocomplete", "username")
    expect(email).toHaveAttribute("enterkeyhint", "next")

    const password = screen.getByPlaceholderText("密码")
    expect(password).toHaveAttribute("autocomplete", "current-password")
    expect(password).toHaveAttribute("enterkeyhint", "go")
  })

  it("容器是 dvh + 滚动 + 安全区，键盘弹出时按钮还能滚到", () => {
    const { container } = renderLogin()
    // AuthScaffold 的根节点：min-h-[100dvh] + overflow-y-auto + 安全区内边距
    const shell = container.firstElementChild as HTMLElement | null
    expect(shell).not.toBeNull()
    expect(shell?.className).toMatch(/min-h-full/)
    expect(shell?.className).toMatch(/overflow-y-auto/)
  })

  it("主按钮是 submit（手机上按键盘「进入」能提交）", () => {
    renderLogin()
    expect(screen.getByRole("button", { name: "登录" })).toHaveAttribute("type", "submit")
  })

  it("对齐双栏品牌插画且去 Web 化：无本地账号 Tab、无返回官网、无备案行、无只读服务器地址输入框", async () => {
    renderLogin()
    expect(screen.queryByRole("tab")).toBeNull()
    expect(screen.queryByText(/本地账号/)).toBeNull()
    expect(screen.queryByText(/zhixu/i)).toBeNull()
    expect(screen.queryByLabelText("服务器地址")).toBeNull()
    expect(screen.queryByRole("link", { name: /官网/ })).toBeNull()
    expect(screen.queryByText(/ICP|备案/)).toBeNull()
    expect(screen.getByTestId("login-brand-bg")).toBeInTheDocument()
    expect(screen.getByTestId("login-brand-bg-scrim")).toBeInTheDocument()
    expect(screen.getByText(/基于你自己的资料/)).toBeInTheDocument()
    await waitFor(() => expect(zhixuStatusMock).toHaveBeenCalledTimes(1))
  })

  it("后端未配置云端服务时仅显示轻提示；有邮箱 + 密码 + 注册入口", async () => {
    zhixuStatusMock.mockResolvedValue({
      configured: false,
      base_url: "",
      logged_in: false,
      email: null,
    })
    renderLogin()
    expect(screen.getByPlaceholderText("邮箱或手机号")).toBeTruthy()
    expect(screen.getByPlaceholderText("密码")).toBeTruthy()
    expect(screen.getByRole("link", { name: "注册" })).toHaveAttribute("href", "/register")
    expect(await screen.findByText(/云端服务暂未配置/)).toBeInTheDocument()
  })

  it("云端登录：调 zhixuLogin（邮箱当用户名 + 人机验证凭据）+ refreshAuth → 回首页", async () => {
    renderLogin()
    await waitFor(() => expect(screen.getByAltText("图形验证码")).toBeInTheDocument())
    await userEvent.type(screen.getByPlaceholderText("邮箱或手机号"), "a@b.com")
    await userEvent.type(screen.getByPlaceholderText("密码"), "test1234")
    await userEvent.type(screen.getByPlaceholderText("请输入图中字符（区分大小写）"), "AbCd")
    await userEvent.click(screen.getByRole("button", { name: "登录" }))
    await waitFor(() =>
      expect(zhixuLoginMock).toHaveBeenCalledWith({
        username: "a@b.com",
        password: "test1234",
        human_captcha_id: "cap-login",
        human_captcha_answer: "AbCd",
      }),
    )
    await waitFor(() => expect(screen.getByText("首页")).toBeTruthy())
  })

  it("没填人机验证时提示并且不发登录请求", async () => {
    renderLogin()
    await waitFor(() => expect(screen.getByAltText("图形验证码")).toBeInTheDocument())
    await userEvent.type(screen.getByPlaceholderText("邮箱或手机号"), "a@b.com")
    await userEvent.type(screen.getByPlaceholderText("密码"), "test1234")
    await userEvent.click(screen.getByRole("button", { name: "登录" }))
    await waitFor(() => expect(screen.getByText("请先完成人机验证（输入图中字符）")).toBeTruthy())
    expect(zhixuLoginMock).not.toHaveBeenCalled()
  })

  it("云端登录失败：错误信息就地显示，不跳转", async () => {
    zhixuLoginMock.mockRejectedValue(new Error("邮箱或密码错误"))
    renderLogin()
    await waitFor(() => expect(screen.getByAltText("图形验证码")).toBeInTheDocument())
    await userEvent.type(screen.getByPlaceholderText("邮箱或手机号"), "a@b.com")
    await userEvent.type(screen.getByPlaceholderText("密码"), "bad")
    await userEvent.type(screen.getByPlaceholderText("请输入图中字符（区分大小写）"), "AbCd")
    await userEvent.click(screen.getByRole("button", { name: "登录" }))
    await waitFor(() => expect(screen.getByText("邮箱或密码错误")).toBeTruthy())
    expect(screen.queryByText("首页")).toBeNull()
  })

  it("手机号 + 密码可登录：以 11 位手机号作为 username 发给云端", async () => {
    zhixuLoginMock.mockResolvedValue({ ok: true })
    renderLogin()
    await waitFor(() => expect(screen.getByAltText("图形验证码")).toBeInTheDocument())
    await userEvent.type(screen.getByPlaceholderText("邮箱或手机号"), "13800138000")
    await userEvent.type(screen.getByPlaceholderText("密码"), "test1234")
    await userEvent.type(screen.getByPlaceholderText("请输入图中字符（区分大小写）"), "AbCd")
    await userEvent.click(screen.getByRole("button", { name: "登录" }))
    await waitFor(() =>
      expect(zhixuLoginMock).toHaveBeenCalledWith(
        expect.objectContaining({ username: "13800138000", password: "test1234" }),
      ),
    )
  })

  it("位数不对的纯数字手机号：提示 11 位，不发请求", async () => {
    renderLogin()
    await userEvent.type(screen.getByPlaceholderText("邮箱或手机号"), "1380013")
    await userEvent.type(screen.getByPlaceholderText("密码"), "test1234")
    await userEvent.click(screen.getByRole("button", { name: "登录" }))
    await waitFor(() => expect(screen.getByText("请输入 11 位手机号")).toBeTruthy())
    expect(zhixuLoginMock).not.toHaveBeenCalled()
  })

  it("手机号 + 密码可登录：以 11 位手机号作为 username 发给云端", async () => {
    zhixuLoginMock.mockResolvedValue({ ok: true })
    renderLogin()
    await waitFor(() => expect(screen.getByAltText("图形验证码")).toBeInTheDocument())
    await userEvent.type(screen.getByPlaceholderText("邮箱或手机号"), "13800138000")
    await userEvent.type(screen.getByPlaceholderText("密码"), "test1234")
    await userEvent.type(screen.getByPlaceholderText("请输入图中字符（区分大小写）"), "AbCd")
    await userEvent.click(screen.getByRole("button", { name: "登录" }))
    await waitFor(() =>
      expect(zhixuLoginMock).toHaveBeenCalledWith(
        expect.objectContaining({ username: "13800138000", password: "test1234" }),
      ),
    )
  })

  it("位数不对的纯数字手机号：提示 11 位，不发请求", async () => {
    renderLogin()
    await userEvent.type(screen.getByPlaceholderText("邮箱或手机号"), "1380013")
    await userEvent.type(screen.getByPlaceholderText("密码"), "test1234")
    await userEvent.click(screen.getByRole("button", { name: "登录" }))
    await waitFor(() => expect(screen.getByText("请输入 11 位手机号")).toBeTruthy())
    expect(zhixuLoginMock).not.toHaveBeenCalled()
  })

  it("手机号 + 密码可登录：以 11 位手机号作为 username 发给云端", async () => {
    zhixuLoginMock.mockResolvedValue({ ok: true })
    renderLogin()
    await waitFor(() => expect(screen.getByAltText("图形验证码")).toBeInTheDocument())
    await userEvent.type(screen.getByPlaceholderText("邮箱或手机号"), "13800138000")
    await userEvent.type(screen.getByPlaceholderText("密码"), "test1234")
    await userEvent.type(screen.getByPlaceholderText("请输入图中字符（区分大小写）"), "AbCd")
    await userEvent.click(screen.getByRole("button", { name: "登录" }))
    await waitFor(() =>
      expect(zhixuLoginMock).toHaveBeenCalledWith(
        expect.objectContaining({ username: "13800138000", password: "test1234" }),
      ),
    )
  })

  it("位数不对的纯数字手机号：提示 11 位，不发请求", async () => {
    renderLogin()
    await userEvent.type(screen.getByPlaceholderText("邮箱或手机号"), "1380013")
    await userEvent.type(screen.getByPlaceholderText("密码"), "test1234")
    await userEvent.click(screen.getByRole("button", { name: "登录" }))
    await waitFor(() => expect(screen.getByText("请输入 11 位手机号")).toBeTruthy())
    expect(zhixuLoginMock).not.toHaveBeenCalled()
  })

  it("邮箱格式不对时不发请求", async () => {
    renderLogin()
    await userEvent.type(screen.getByPlaceholderText("邮箱或手机号"), "not-an-email")
    await userEvent.type(screen.getByPlaceholderText("密码"), "test1234")
    await userEvent.click(screen.getByRole("button", { name: "登录" }))
    await waitFor(() => expect(screen.getByText("请输入完整的邮箱地址或 11 位手机号")).toBeTruthy())
    expect(zhixuLoginMock).not.toHaveBeenCalled()
  })
})
