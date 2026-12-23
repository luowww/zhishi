import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter, Route, Routes } from "react-router-dom"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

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
  await user.type(screen.getByPlaceholderText("邮箱或手机号"), "student@example.com")
  await user.type(screen.getByPlaceholderText("验证码"), "123456")
  await user.type(screen.getByPlaceholderText("密码"), "secret-123")
  await user.type(screen.getByPlaceholderText("确认密码"), "secret-123")
  await user.click(screen.getByRole("checkbox"))
}

function adultCheckbox(): HTMLInputElement {
  return document.querySelector('input[name="confirmed-adult"]') as HTMLInputElement
}

function expectFormKept() {
  expect(screen.getByPlaceholderText("邮箱或手机号")).toHaveValue("student@example.com")
  expect(screen.getByPlaceholderText("验证码")).toHaveValue("123456")
  expect(screen.getByPlaceholderText("密码")).toHaveValue("secret-123")
  expect(screen.getByPlaceholderText("确认密码")).toHaveValue("secret-123")
  expect(adultCheckbox()).toBeChecked()
}

/** 给弹层一个 390px 宽的手机视口矩形，用于边缘起手判定 */
function mockPhoneRect(el: Element) {
  Object.defineProperty(el, "getBoundingClientRect", {
    configurable: true,
    value: () => ({
      left: 0,
      right: 390,
      top: 0,
      bottom: 800,
      width: 390,
      height: 800,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }),
  })
}

function swipeOn(el: Element, fromX: number, toX: number, fromY = 300, toY = 304) {
  const start = [{ identifier: 1, clientX: fromX, clientY: fromY }]
  const end = [{ identifier: 1, clientX: toX, clientY: toY }]
  fireEvent.touchStart(el, { touches: start, changedTouches: start })
  fireEvent.touchEnd(el, { touches: [], changedTouches: end })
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

  afterEach(() => {
    vi.restoreAllMocks()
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

    await user.type(screen.getByPlaceholderText("邮箱或手机号"), "keep@example.com")
    await user.click(screen.getByRole("button", { name: "《竹渐隐私政策》" }))

    const dialog = await screen.findByRole("dialog")
    expect(
      within(dialog).getByRole("heading", { level: 1, name: "竹渐隐私政策" }),
    ).toBeInTheDocument()
    expect(adultCheckbox()).not.toBeChecked()

    await user.click(within(dialog).getByRole("button", { name: "返回" }))
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
    expect(screen.getByPlaceholderText("邮箱或手机号")).toHaveValue("keep@example.com")
    expect(adultCheckbox()).not.toBeChecked()
  })

  it("关闭后焦点回到打开弹层的协议按钮", async () => {
    const user = userEvent.setup()
    renderRegister()
    const trigger = screen.getByRole("button", { name: "《竹渐用户服务协议》" })

    await user.click(trigger)
    const dialog = await screen.findByRole("dialog")
    await user.click(within(dialog).getByRole("button", { name: "返回" }))

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
    await waitFor(() => expect(trigger).toHaveFocus())
  })

  it("从左右边缘快速滑动可关闭弹层并保留输入", async () => {
    const user = userEvent.setup()
    renderRegister()
    await fillForm(user)
    await user.click(screen.getByRole("button", { name: "《竹渐用户服务协议》" }))
    const dialog = await screen.findByRole("dialog")
    mockPhoneRect(dialog)

    // 左边缘起手向右滑
    swipeOn(dialog, 20, 180)
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
    expectFormKept()

    // 右边缘起手向左滑
    await user.click(screen.getByRole("button", { name: "《竹渐隐私政策》" }))
    const dialog2 = await screen.findByRole("dialog")
    mockPhoneRect(dialog2)
    swipeOn(dialog2, 370, 210)
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
    expectFormKept()
  })

  it("滑动起始点不在左右边缘区域时不关闭弹层", async () => {
    const user = userEvent.setup()
    renderRegister()
    await fillForm(user)
    await user.click(screen.getByRole("button", { name: "《竹渐用户服务协议》" }))
    const dialog = await screen.findByRole("dialog")
    mockPhoneRect(dialog)

    swipeOn(dialog, 150, 320)
    expect(screen.getByRole("dialog")).toBeInTheDocument()
    expectFormKept()
  })

  it("慢速拖动超过 600ms 不触发关闭", async () => {
    let now = 10_000
    vi.spyOn(Date, "now").mockImplementation(() => now)
    const user = userEvent.setup()
    renderRegister()
    await fillForm(user)
    await user.click(screen.getByRole("button", { name: "《竹渐用户服务协议》" }))
    const dialog = await screen.findByRole("dialog")
    mockPhoneRect(dialog)

    const start = [{ identifier: 1, clientX: 20, clientY: 300 }]
    const end = [{ identifier: 1, clientX: 190, clientY: 304 }]
    fireEvent.touchStart(dialog, { touches: start, changedTouches: start })
    now += 900
    fireEvent.touchEnd(dialog, { touches: [], changedTouches: end })

    expect(screen.getByRole("dialog")).toBeInTheDocument()
    expectFormKept()
  })

  it("正文已滚动或手势中发生滚动时不触发关闭", async () => {
    const user = userEvent.setup()
    renderRegister()
    await fillForm(user)
    await user.click(screen.getByRole("button", { name: "《竹渐用户服务协议》" }))
    const dialog = await screen.findByRole("dialog")
    mockPhoneRect(dialog)
    const scroller = dialog.querySelector("[data-swipe-scroll]") as HTMLElement
    expect(scroller).not.toBeNull()

    // 正文已滚到中段
    scroller.scrollTop = 240
    swipeOn(dialog, 20, 190)
    expect(screen.getByRole("dialog")).toBeInTheDocument()

    // 回到顶部起手，但手势过程中滚动位置变化
    scroller.scrollTop = 0
    const start = [{ identifier: 1, clientX: 20, clientY: 300 }]
    const end = [{ identifier: 1, clientX: 190, clientY: 304 }]
    fireEvent.touchStart(dialog, { touches: start, changedTouches: start })
    scroller.scrollTop = 48
    fireEvent.touchEnd(dialog, { touches: [], changedTouches: end })
    expect(screen.getByRole("dialog")).toBeInTheDocument()
    expectFormKept()
  })
})
