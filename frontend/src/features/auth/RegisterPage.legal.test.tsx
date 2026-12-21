import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter, Route, Routes } from "react-router-dom"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { RegisterPage } from "./RegisterPage"

const zhixuRegisterPolicy = vi.fn()
const captcha = vi.fn()

vi.mock("@/lib/api", () => ({
  isServerConfigured: () => true,
  authApi: {
    captcha: (...args: unknown[]) => captcha(...args),
    zhixuRegisterPolicy: (...args: unknown[]) => zhixuRegisterPolicy(...args),
    zhixuSendCode: vi.fn(),
    zhixuRegister: vi.fn(),
    zhixuLogin: vi.fn(),
  },
}))

vi.mock("@/context/AuthContext", () => ({
  useAuth: () => ({
    authPhase: "need_login",
    refreshAuth: vi.fn().mockResolvedValue("authed"),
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
        <Route path="/terms" element={<div>错误：跳转到了独立协议页</div>} />
        <Route path="/privacy" element={<div>错误：跳转到了独立隐私页</div>} />
      </Routes>
    </MemoryRouter>,
  )
}

async function fillForm(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByPlaceholderText("邮箱"), "student@example.com")
  await user.type(screen.getByPlaceholderText("验证码"), "123456")
  await user.type(screen.getByPlaceholderText("密码"), "secret-123")
  await user.type(screen.getByPlaceholderText("确认密码"), "secret-123")
  await user.click(screen.getByRole("checkbox"))
}

function adultCheckbox(): HTMLInputElement {
  return document.querySelector('input[name="confirmed-adult"]') as HTMLInputElement
}

function expectFormKept() {
  expect(screen.getByPlaceholderText("邮箱")).toHaveValue("student@example.com")
  expect(screen.getByPlaceholderText("验证码")).toHaveValue("123456")
  expect(screen.getByPlaceholderText("密码")).toHaveValue("secret-123")
  expect(screen.getByPlaceholderText("确认密码")).toHaveValue("secret-123")
  expect(screen.getByRole("checkbox")).toBeChecked()
}

describe("注册页协议弹层", () => {
  beforeEach(() => {
    captcha.mockReset()
    captcha.mockResolvedValue({
      captcha_id: "cap-register",
      image_data_url: "data:image/png;base64,AA==",
      expires_in: 300,
    })
    zhixuRegisterPolicy.mockReset()
    zhixuRegisterPolicy.mockResolvedValue({
      captcha_provider: "none",
      captcha: null,
      email_verification_required: true,
    })
  })

  it("点用户协议在页内打开全文，返回后已填表单和勾选状态都保留", async () => {
    const user = userEvent.setup()
    renderRegister()
    await fillForm(user)

    await user.click(screen.getByRole("button", { name: "《竹渐用户服务协议》" }))

    const dialog = await screen.findByRole("dialog")
    expect(
      within(dialog).getByRole("heading", { level: 1, name: "竹渐用户服务协议" }),
    ).toBeInTheDocument()
    expect(within(dialog).getByText(/第一条 协议主体与接受/)).toBeInTheDocument()
    expect(screen.queryByText("错误：跳转到了独立协议页")).toBeNull()

    await user.click(within(dialog).getByRole("button", { name: "返回" }))

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
    expectFormKept()
  })

  it("打开隐私政策不会取消「年满 18 周岁」勾选，关闭后数据仍在", async () => {
    const user = userEvent.setup()
    renderRegister()
    expect(adultCheckbox()).not.toBeChecked()

    await user.type(screen.getByPlaceholderText("邮箱"), "keep@example.com")
    await user.click(screen.getByRole("button", { name: "《竹渐隐私政策》" }))

    const dialog = await screen.findByRole("dialog")
    expect(
      within(dialog).getByRole("heading", { level: 1, name: "竹渐隐私政策" }),
    ).toBeInTheDocument()
    expect(adultCheckbox()).not.toBeChecked()

    await user.click(within(dialog).getByRole("button", { name: "返回" }))
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
    expect(screen.getByPlaceholderText("邮箱")).toHaveValue("keep@example.com")
    expect(adultCheckbox()).not.toBeChecked()
  })

  it("协议弹层支持左右滑动关闭并保留输入", async () => {
    const user = userEvent.setup()
    renderRegister()
    await fillForm(user)
    await user.click(screen.getByRole("button", { name: "《竹渐用户服务协议》" }))
    const dialog = await screen.findByRole("dialog")

    const start = [{ identifier: 1, clientX: 60, clientY: 300 }]
    const end = [{ identifier: 1, clientX: 220, clientY: 304 }]
    fireEvent.touchStart(dialog, { touches: start, changedTouches: start })
    fireEvent.touchEnd(dialog, { touches: [], changedTouches: end })

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
    expectFormKept()
  })
})
