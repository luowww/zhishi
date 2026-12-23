import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter, Route, Routes } from "react-router-dom"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { LoginPage } from "./LoginPage"

const zhixuStatus = vi.fn()
const zhixuLogin = vi.fn()
const captcha = vi.fn()

vi.mock("@/lib/api", () => ({
  isServerConfigured: () => true,
  authApi: {
    zhixuStatus: (...args: unknown[]) => zhixuStatus(...args),
    zhixuLogin: (...args: unknown[]) => zhixuLogin(...args),
    captcha: (...args: unknown[]) => captcha(...args),
  },
}))

vi.mock("@/context/AuthContext", () => ({
  useAuth: () => ({
    authPhase: "need_login",
    refreshAuth: vi.fn().mockResolvedValue("authed"),
  }),
}))

function renderLogin() {
  return render(
    <MemoryRouter initialEntries={["/login"]}>
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="/register" element={<div>注册页</div>} />
        <Route path="/terms" element={<div>错误：跳转到了独立协议页</div>} />
        <Route path="/privacy" element={<div>错误：跳转到了独立隐私页</div>} />
      </Routes>
    </MemoryRouter>,
  )
}

describe("登录页协议弹层", () => {
  beforeEach(() => {
    zhixuStatus.mockReset()
    zhixuStatus.mockResolvedValue({
      configured: true,
      base_url: "http://127.0.0.1:8765",
      logged_in: false,
      email: null,
    })
    zhixuLogin.mockReset()
    captcha.mockReset()
    captcha.mockResolvedValue({
      captcha_id: "cap-login",
      image_data_url: "data:image/png;base64,AA==",
      expires_in: 300,
    })
  })

  it("点用户协议在页内弹层打开全文，不切路由且保留已填账号密码", async () => {
    const user = userEvent.setup()
    renderLogin()

    await user.type(screen.getByPlaceholderText("邮箱或手机号"), "student@example.com")
    await user.type(screen.getByPlaceholderText("密码"), "secret-123")
    await user.click(screen.getByRole("button", { name: "《竹渐用户服务协议》" }))

    const dialog = await screen.findByRole("dialog")
    expect(
      within(dialog).getByRole("heading", { level: 1, name: "竹渐用户服务协议" }),
    ).toBeInTheDocument()
    expect(within(dialog).getByText(/第一条 协议主体与接受/)).toBeInTheDocument()
    expect(screen.queryByText("错误：跳转到了独立协议页")).toBeNull()

    await user.click(within(dialog).getByRole("button", { name: "返回" }))
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
    expect(screen.getByPlaceholderText("邮箱或手机号")).toHaveValue("student@example.com")
    expect(screen.getByPlaceholderText("密码")).toHaveValue("secret-123")
  })

  it("点隐私政策打开弹层，关闭后焦点回到触发按钮", async () => {
    const user = userEvent.setup()
    renderLogin()
    const trigger = screen.getByRole("button", { name: "《竹渐隐私政策》" })

    await user.click(trigger)
    const dialog = await screen.findByRole("dialog")
    expect(
      within(dialog).getByRole("heading", { level: 1, name: "竹渐隐私政策" }),
    ).toBeInTheDocument()
    expect(screen.queryByText("错误：跳转到了独立隐私页")).toBeNull()

    await user.click(within(dialog).getByRole("button", { name: "返回" }))
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
    await waitFor(() => expect(trigger).toHaveFocus())
  })

  it("按 Esc 关闭弹层并恢复焦点，账号输入仍在", async () => {
    const user = userEvent.setup()
    renderLogin()
    const trigger = screen.getByRole("button", { name: "《竹渐用户服务协议》" })
    await user.type(screen.getByPlaceholderText("邮箱或手机号"), "13800000000")

    await user.click(trigger)
    await screen.findByRole("dialog")
    await user.keyboard("{Escape}")

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
    await waitFor(() => expect(trigger).toHaveFocus())
    expect(screen.getByPlaceholderText("邮箱或手机号")).toHaveValue("13800000000")
  })
})
