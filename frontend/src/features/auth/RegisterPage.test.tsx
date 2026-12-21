import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter, Route, Routes } from "react-router-dom"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { RegisterPage } from "./RegisterPage"

/**
 * 注册页的行为防回归：
 *  - 验证码按钮点一次就进入 60 秒倒计时（否则用户会狂点、后端会被打）；
 *  - 两次密码不一致时**不发请求**；
 *  - 注册成功后要**自动登录**（用户不该注册完还得自己登一次）。
 * 移动端尺寸/自动填充规则和登录页共用 AuthScaffold，这里只挑关键几条断言。
 */
const sendCodeMock = vi.fn()
const registerMock = vi.fn()
const zhixuLoginMock = vi.fn()
const refreshAuthMock = vi.fn()
const captchaMock = vi.fn()

vi.mock("@/lib/api", () => ({
  isServerConfigured: () => true,
  authApi: {
    zhixuSendCode: (...args: unknown[]) => sendCodeMock(...args),
    zhixuRegister: (...args: unknown[]) => registerMock(...args),
    zhixuLogin: (...args: unknown[]) => zhixuLoginMock(...args),
    captcha: (...args: unknown[]) => captchaMock(...args),
    zhixuRegisterPolicy: vi.fn().mockResolvedValue({
      captcha_provider: "none",
      captcha: null,
      email_verification_required: true,
    }),
  },
}))

vi.mock("@/context/AuthContext", () => ({
  useAuth: () => ({
    authPhase: "need_login",
    refreshAuth: refreshAuthMock,
  }),
}))

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}))

function renderRegister() {
  return render(
    <MemoryRouter initialEntries={["/register"]}>
      <Routes>
        <Route path="/register" element={<RegisterPage />} />
        <Route path="/login" element={<div>登录页</div>} />
        <Route path="/" element={<div>首页</div>} />
      </Routes>
    </MemoryRouter>,
  )
}

/** 填完四个输入框 + 勾选成年确认（不含验证码请求） */
async function fillForm(opts: {
  email?: string
  code?: string
  password?: string
  confirm?: string
  adult?: boolean
}) {
  const user = userEvent.setup()
  await user.type(screen.getByPlaceholderText("邮箱或手机号"), opts.email ?? "a@b.com")
  await user.type(screen.getByPlaceholderText("验证码"), opts.code ?? "123456")
  await user.type(screen.getByPlaceholderText("密码"), opts.password ?? "secret123")
  await user.type(screen.getByPlaceholderText("确认密码"), opts.confirm ?? "secret123")
  if (opts.adult !== false) {
    await user.click(screen.getByRole("checkbox", { name: /18 周岁/ }))
  }
  await user.type(screen.getByPlaceholderText("请输入图中字符（区分大小写）"), "AbCd")
  return user
}

describe("注册页（云端账号）", () => {
  beforeEach(() => {
    sendCodeMock.mockReset()
    registerMock.mockReset()
    zhixuLoginMock.mockReset()
    refreshAuthMock.mockReset()
    captchaMock.mockReset()
    captchaMock.mockResolvedValue({ captcha_id: "cap-register", image_data_url: "data:image/png;base64,AA==", expires_in: 300 })
    sendCodeMock.mockResolvedValue({ ok: true })
    registerMock.mockResolvedValue({ ok: true, email: "a@b.com" })
    zhixuLoginMock.mockResolvedValue({ ok: true })
    refreshAuthMock.mockResolvedValue("authed")
  })

  it("手机号注册：可发短信验证码，并以手机号提交注册和自动登录", async () => {
    renderRegister()
    const user = await fillForm({ email: "13800138000" })
    await user.click(screen.getByRole("button", { name: "发送验证码" }))
    await waitFor(() => expect(sendCodeMock).toHaveBeenCalledWith({ email: "13800138000" }))
    expect(await screen.findByText("验证码已发送，请查收短信")).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "注册" }))
    await waitFor(() =>
      expect(registerMock).toHaveBeenCalledWith(
        expect.objectContaining({ email: "13800138000", verification_code: "123456" }),
      ),
    )
    await waitFor(() =>
      expect(zhixuLoginMock).toHaveBeenCalledWith(
        expect.objectContaining({ username: "13800138000" }),
      ),
    )
  })

  it("纯数字但不是 11 位手机号：提示位数，不发验证码", async () => {
    const user = userEvent.setup()
    renderRegister()
    await user.type(screen.getByPlaceholderText("邮箱或手机号"), "1380013")
    await user.click(screen.getByRole("button", { name: "发送验证码" }))
    expect(await screen.findByText("请输入 11 位手机号")).toBeInTheDocument()
    expect(sendCodeMock).not.toHaveBeenCalled()
  })

  it("邮箱 / 验证码 / 密码 / 确认密码都在，复用双栏品牌插画且品牌统一为竹渐", () => {
    renderRegister()
    expect(screen.getByPlaceholderText("邮箱或手机号")).toBeInTheDocument()
    expect(screen.getByPlaceholderText("验证码")).toBeInTheDocument()
    expect(screen.getByPlaceholderText("密码")).toBeInTheDocument()
    expect(screen.getByPlaceholderText("确认密码")).toBeInTheDocument()
    expect(screen.getByRole("link", { name: "登录" })).toHaveAttribute("href", "/login")
    expect(screen.getByTestId("login-brand-bg")).toBeInTheDocument()
    expect(screen.getByTestId("login-brand-bg-scrim")).toBeInTheDocument()
    expect(screen.queryByText(/知拾/)).toBeNull()
    expect(screen.queryByRole("link", { name: /官网/ })).toBeNull()
    expect(screen.queryByText(/ICP|备案/)).toBeNull()
  })

  it("移动端输入框 ≥16px 高 48px，邮箱不自动大写", () => {
    renderRegister()
    const email = screen.getByPlaceholderText("邮箱或手机号")
    expect(email.className).toContain("text-[16px]")
    expect(email.className).toContain("h-12")
    expect(email.getAttribute("autocapitalize")).toBe("none")
    expect(email.getAttribute("autocomplete")).toBe("username")
  })

  it("点「发送验证码」→ 调接口 → 按钮进入 60 秒倒计时且不可再点", async () => {
    const user = userEvent.setup()
    renderRegister()
    await user.type(screen.getByPlaceholderText("邮箱或手机号"), "a@b.com")
    await user.click(screen.getByRole("button", { name: "发送验证码" }))

    await waitFor(() => expect(sendCodeMock).toHaveBeenCalledWith({ email: "a@b.com" }))
    const button = await screen.findByRole("button", { name: /60 秒后重发/ })
    expect(button).toBeDisabled()
    // 再点也不会重复发
    await user.click(button)
    expect(sendCodeMock).toHaveBeenCalledTimes(1)
  })

  it("邮箱格式不对时不发验证码", async () => {
    const user = userEvent.setup()
    renderRegister()
    await user.type(screen.getByPlaceholderText("邮箱或手机号"), "nope")
    await user.click(screen.getByRole("button", { name: "发送验证码" }))
    expect(await screen.findByText("请输入完整的邮箱地址或 11 位手机号")).toBeInTheDocument()
    expect(sendCodeMock).not.toHaveBeenCalled()
  })

  it("两次密码不一致：就地报错，不发注册请求", async () => {
    renderRegister()
    const user = await fillForm({ password: "secret123", confirm: "secret124" })
    await user.click(screen.getByRole("button", { name: "注册" }))
    expect(await screen.findByText("两次输入的密码不一致")).toBeInTheDocument()
    expect(registerMock).not.toHaveBeenCalled()
  })

  it("注册成功 → 自动登录 → 回首页", async () => {
    renderRegister()
    const user = await fillForm({})
    await user.click(screen.getByRole("button", { name: "注册" }))

    await waitFor(() =>
      expect(registerMock).toHaveBeenCalledWith({
        email: "a@b.com",
        password: "secret123",
        verification_code: "123456",
        // zhixu 硬性要求，缺了就是 422 ADULT_CONFIRM_REQUIRED
        confirmed_adult: true,
        agreed_terms: true,
        agreed_privacy: true,
        human_captcha_id: "cap-register",
        human_captcha_answer: "AbCd",
      }),
    )
    expect(zhixuLoginMock).toHaveBeenCalledWith({ username: "a@b.com", password: "secret123" })
    expect(refreshAuthMock).toHaveBeenCalled()
    expect(await screen.findByText("首页")).toBeInTheDocument()
  })

  it("没勾「已满 18 周岁」：就地报错，不发注册请求", async () => {
    renderRegister()
    const user = await fillForm({ adult: false })
    await user.click(screen.getByRole("button", { name: "注册" }))

    expect(await screen.findByText("请先确认已年满 18 周岁")).toBeInTheDocument()
    expect(registerMock).not.toHaveBeenCalled()
  })

  it("注册成功但自动登录失败：不提示「注册失败」，退回登录页", async () => {
    zhixuLoginMock.mockRejectedValue(new Error("服务器忙"))
    renderRegister()
    const user = await fillForm({})
    await user.click(screen.getByRole("button", { name: "注册" }))
    expect(await screen.findByText("登录页")).toBeInTheDocument()
  })

  it("注册失败：错误就地显示，不跳转", async () => {
    registerMock.mockRejectedValue(new Error("验证码错误或已过期"))
    renderRegister()
    const user = await fillForm({})
    await user.click(screen.getByRole("button", { name: "注册" }))

    expect(await screen.findByText("验证码错误或已过期")).toBeInTheDocument()
    expect(zhixuLoginMock).not.toHaveBeenCalled()
    expect(screen.queryByText("首页")).not.toBeInTheDocument()
  })
})
