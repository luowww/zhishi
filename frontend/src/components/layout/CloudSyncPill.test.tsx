import { render, screen, waitFor, act, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter } from "react-router-dom"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { SYNC_FAILURE_EVENT, MSG_UNSUPPORTED, __resetSyncFailureState } from "@/lib/syncFailure"

const mocks = vi.hoisted(() => ({
  zhixuStatus: vi.fn(),
  zhixuSyncStatus: vi.fn(),
  zhixuSync: vi.fn(),
  points: vi.fn(),
  authPhase: "authed" as "authed" | "need_login",
  theme: "light",
  setTheme: vi.fn(),
}))

vi.mock("next-themes", () => ({
  useTheme: () => ({
    theme: mocks.theme,
    setTheme: mocks.setTheme,
  }),
}))

vi.mock("@/context/AuthContext", () => ({
  useAuth: () => ({
    authPhase: mocks.authPhase,
    logout: vi.fn().mockResolvedValue(undefined),
    user: { id: 1, email: "me@example.com", nickname: "林远", is_active: true },
  }),
}))

vi.mock("@/lib/api", () => ({
  authApi: {
    zhixuStatus: (...args: unknown[]) => mocks.zhixuStatus(...args),
    zhixuSyncStatus: (...args: unknown[]) => mocks.zhixuSyncStatus(...args),
    zhixuSync: (...args: unknown[]) => mocks.zhixuSync(...args),
    storage: vi.fn().mockResolvedValue({ used_bytes: 0, limit_bytes: 1024 }),
    points: () => mocks.points(),
  },
}))

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}))

import { SyncStatusProvider } from "@/context/SyncStatusContext"
import { CloudSyncPill } from "./CloudSyncPill"

function renderPill() {
  return render(
    <MemoryRouter>
      <SyncStatusProvider>
        <CloudSyncPill />
      </SyncStatusProvider>
    </MemoryRouter>,
  )
}

describe("T4 · CloudSyncPill 侧栏云同步状态微胶囊", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    __resetSyncFailureState()
    mocks.authPhase = "authed"
    mocks.points.mockResolvedValue({ balance: 100, available: 100, frozen_amount: 0, display_balance: 100 })
    mocks.zhixuStatus.mockResolvedValue({
      configured: true,
      base_url: "https://cloud.example.com",
      logged_in: true,
      email: "me@example.com",
      revoked: false,
    })
    mocks.zhixuSyncStatus.mockResolvedValue({
      pending: 0,
      last_pull_at: "2026-01-02T09:30:00",
      last_push_at: "2026-01-02T09:30:00",
    })
    mocks.zhixuSync.mockResolvedValue({
      push: { pushed: 2, failed: 0, pending: 0 },
      pull: { pulled: 1 },
    })
  })

  it("已同步态显示绿点与「已同步」，点击弹出 Popover 显示账号、时间并可点击「立即同步」", async () => {
    const user = userEvent.setup()
    renderPill()

    const trigger = await screen.findByRole("button", { name: /云同步状态/ })
    await waitFor(() => expect(trigger.textContent).toContain("已同步"))
    expect(trigger.querySelector("[data-sync-dot='synced']")).toBeTruthy()

    await user.click(trigger)
    const popover = await screen.findByRole("dialog")
    expect(within(popover).getByText("me@example.com")).toBeInTheDocument()
    expect(screen.getByText("2026-01-02 09:30")).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: /立即同步/ }))
    await waitFor(() => expect(mocks.zhixuSync).toHaveBeenCalledTimes(1))
  })

  it("有待上传条数时显示琥珀点与「待同步 N 条」", async () => {
    mocks.zhixuSyncStatus.mockResolvedValue({
      pending: 4,
      last_pull_at: "2026-01-02T09:30:00",
      last_push_at: null,
    })
    renderPill()

    const trigger = await screen.findByRole("button", { name: /云同步状态/ })
    await waitFor(() => expect(trigger.textContent).toContain("待同步 4 条"))
    expect(trigger.querySelector("[data-sync-dot='pending']")).toBeTruthy()
  })

  it("同步失败后切换为红点与「同步异常」", async () => {
    const user = userEvent.setup()
    mocks.zhixuSync.mockRejectedValue(new Error("网络连接失败"))
    renderPill()

    const trigger = await screen.findByRole("button", { name: /云同步状态/ })
    await waitFor(() => expect(trigger.textContent).toContain("已同步"))

    await user.click(trigger)
    await user.click(screen.getByRole("button", { name: /立即同步/ }))

    await waitFor(() => expect(trigger.querySelector("[data-sync-dot='error']")).toBeTruthy())
    expect(trigger.textContent).toContain("同步异常")
  })

  it("云端没有同步接口时显示「仅本机可用」，弹层给出原因与重试入口", async () => {
    const user = userEvent.setup()
    renderPill()

    const trigger = await screen.findByRole("button", { name: /云同步状态/ })
    await waitFor(() => expect(trigger.textContent).toContain("已同步"))

    // 模拟页面级 pull 撞上云端 404 后广播的失败事件
    act(() => {
      window.dispatchEvent(
        new CustomEvent(SYNC_FAILURE_EVENT, {
          detail: { kind: "unsupported", message: MSG_UNSUPPORTED, status: 502, at: Date.now() },
        }),
      )
    })

    await waitFor(() => expect(trigger.textContent).toContain("仅本机可用"))
    expect(trigger.querySelector("[data-sync-dot='error']")).toBeTruthy()

    await user.click(trigger)
    expect(await screen.findByText(MSG_UNSUPPORTED)).toBeInTheDocument()
    expect(screen.getByText(/本地功能一切照常/)).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /重试同步/ })).toBeInTheDocument()
  })

  it("弹层提供外观三态切换与唯一设置入口，低占用时不展示存储进度条", async () => {
    const user = userEvent.setup()
    renderPill()

    const trigger = await screen.findByRole("button", { name: /云同步状态/ })
    await user.click(trigger)
    const popover = await screen.findByRole("dialog")

    expect(within(popover).getByRole("button", { name: "设置" })).toBeInTheDocument()
    expect(within(popover).queryByText(/存储空间/)).toBeNull()

    await user.click(within(popover).getByRole("button", { name: "深色模式" }))
    expect(mocks.setTheme).toHaveBeenCalledWith("dark")
  })

  it.each([
    { available: 20, frozen: 80, breakdown: "可用 20 · 冻结 80" },
    { available: 100, frozen: 0, breakdown: null },
  ])("显示总余额，冻结 $frozen 积分时按需展开明细", async ({ available, frozen, breakdown }) => {
    mocks.points.mockResolvedValue({
      balance: 120,
      available,
      frozen_amount: frozen,
      display_balance: 100,
      currency: "POINT",
    })
    const user = userEvent.setup()
    renderPill()

    await user.click(await screen.findByRole("button", { name: /云同步状态/ }))
    const popover = await screen.findByRole("dialog")
    const row = await within(popover).findByRole("button", { name: /积分余额/ })
    expect(await within(row).findByText("100")).toBeInTheDocument()
    if (breakdown) {
      expect(within(row).getByText(breakdown)).toBeInTheDocument()
    } else {
      expect(within(row).queryByText(/可用|冻结/)).toBeNull()
    }
  })

  it("display_balance 缺失时主数值显示占位符且不误用 available，同时正常展示可用与冻结明细", async () => {
    mocks.points.mockResolvedValue({
      balance: 100,
      available: 0,
      frozen_amount: 100,
      display_balance: null,
      currency: "POINT",
    })
    const user = userEvent.setup()
    renderPill()

    await user.click(await screen.findByRole("button", { name: /云同步状态/ }))
    const popover = await screen.findByRole("dialog")
    const row = await within(popover).findByRole("button", { name: /积分余额/ })
    expect(await within(row).findByText("—")).toBeInTheDocument()
    expect(within(row).getByText("可用 0 · 冻结 100")).toBeInTheDocument()
    expect(within(row).queryByText("NaN")).toBeNull()
  })

  it("积分字段全部缺失时不渲染 NaN", async () => {
    mocks.points.mockResolvedValue({
      balance: null,
      available: null,
      frozen_amount: null,
      display_balance: null,
    })
    const user = userEvent.setup()
    renderPill()

    await user.click(await screen.findByRole("button", { name: /云同步状态/ }))
    const popover = await screen.findByRole("dialog")
    const row = await within(popover).findByRole("button", { name: /积分余额/ })
    expect(await within(row).findByText("—")).toBeInTheDocument()
    expect(within(row).queryByText("NaN")).toBeNull()
  })
})
