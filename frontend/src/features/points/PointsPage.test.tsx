import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter } from "react-router-dom"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { PointsPage } from "./PointsPage"
import * as pointsApi from "@/lib/pointsCenter"

vi.mock("@/components/layout/AppShell", () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

vi.mock("@/lib/pointsCenter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/pointsCenter")>()
  return {
    ...actual,
    getPointsAccount: vi.fn(),
    getPointsLedger: vi.fn(),
    getCheckinStatus: vi.fn(),
    claimCheckin: vi.fn(),
    getPointsRewards: vi.fn(),
    claimPointsReward: vi.fn(),
    claimAllPointsRewards: vi.fn(),
    createPointsInviteLink: vi.fn(),
    getRewardDetail: vi.fn(),
    getMallCapabilities: vi.fn(),
    getMallProducts: vi.fn(),
    getMallOrders: vi.fn(),
    getMallOrder: vi.fn(),
    quoteMallOrder: vi.fn(),
    createMallOrder: vi.fn(),
    payMallOrder: vi.fn(),
    cancelMallOrder: vi.fn(),
    compensateMallOrder: vi.fn(),
    sendActivityHeartbeat: vi.fn(),
  }
})

const api = pointsApi as unknown as Record<string, ReturnType<typeof vi.fn>>

const wallet = {
  user_id: 1,
  ledger_cursor: 0,
  display_balance: 300,
  balance: 300,
  frozen_amount: 0,
  available: 300,
  version: 1,
  as_of: "2026-12-19T10:00:00+08:00",
  currency: "POINTS",
  exists: true,
}

const checkin = {
  status: "available",
  business_date: "2026-12-19",
  checked_in_today: false,
  granted_amount: 0,
  planned_amount: 150,
  next_grant_amount: 150,
  capped: false,
  wallet,
  expiring: [],
  server_time: "2026-12-19T10:00:00+08:00",
  replayed: false,
}

function rewards(overrides: Partial<pointsApi.RewardsResponse> = {}): pointsApi.RewardsResponse {
  return {
    business_date: "2026-12-19",
    server_time: "2026-12-19T10:00:00+08:00",
    next_reset_at: "2026-12-20T00:00:00+08:00",
    active_seconds: 900,
    tasks: [
      { task_code: "ai_chat", period: "daily", amount: 50, status: "claimable", reward_id: "r-ai", claim_deadline: null },
      { task_code: "upload_material", period: "daily", amount: 100, status: "pending", reward_id: null, claim_deadline: null },
      { task_code: "active_15m", period: "daily", amount: 50, status: "pending", reward_id: null, claim_deadline: null },
      { task_code: "create_note", period: "once", amount: 200, status: "claimable", reward_id: "r-note", claim_deadline: null },
    ],
    invitations: [],
    next_invite_cursor: null,
    invite_url: null,
    ...overrides,
  }
}

function renderPage() {
  return render(
    <MemoryRouter>
      <PointsPage />
    </MemoryRouter>,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  api.getPointsAccount.mockResolvedValue(wallet)
  api.getPointsLedger.mockResolvedValue({ items: [], next_cursor: null, has_more: false })
  api.getCheckinStatus.mockResolvedValue(checkin)
  api.getPointsRewards.mockResolvedValue(rewards())
  api.getMallCapabilities.mockResolvedValue({
    purchase_enabled: false,
    payment_enabled: false,
    channel: "alipay",
    sandbox: true,
    disabled_reason: "REALPAY_DISABLED",
    single_purchase: { min_amount_cny: 100, max_amount_cny: 50000, step_cny: 100, rate_points_per_yuan: 500 },
  })
  api.getMallProducts.mockResolvedValue([])
  api.getMallOrders.mockResolvedValue({ total: 0, items: [] })
  api.claimPointsReward.mockResolvedValue({ reward_id: "r-ai", granted_amount: 50, ledger_txn_id: "t-1", credited_at: "2026-12-19T10:01:00+08:00", expire_at: "2026-12-29T10:01:00+08:00", replayed: false })
  api.claimAllPointsRewards.mockResolvedValue({ claimed_count: 2, total_granted: 250, receipts: [] })
})

describe("积分中心（客户端）", () => {
  it("展示余额、签到、任务与状态，并渲染一键领取", async () => {
    renderPage()

    expect(await screen.findByText("300")).toBeInTheDocument()
    expect(await screen.findByText("每日签到")).toBeInTheDocument()
    expect(await screen.findByText("完成一次 AI 对话")).toBeInTheDocument()
    expect(screen.getByText("上传一份合规资料")).toBeInTheDocument()
    expect(screen.getByText("新建一篇笔记")).toBeInTheDocument()
    // 活跃 15 分钟任务：900 秒 → 已满 15 / 15
    expect(screen.getByText("15 / 15 分钟")).toBeInTheDocument()
    // 2 项可领 → 出现一键领取
    expect(await screen.findByRole("button", { name: /一键领取全部/ })).toBeInTheDocument()
    expect(screen.queryByText(/充值信息读取失败/)).toBeNull()
    expect(screen.getByText(/在线支付暂未开启/)).toBeInTheDocument()
  })

  it("逐项领取任务奖励并提示到账", async () => {
    const user = userEvent.setup()
    renderPage()

    const claimButton = await screen.findByRole("button", { name: "领取 +50" })
    await user.click(claimButton)

    await waitFor(() => expect(api.claimPointsReward).toHaveBeenCalledWith("r-ai"))
    expect(await screen.findByText(/完成一次 AI 对话：\+50 积分已到账/)).toBeInTheDocument()
  })

  it("一键领取全部奖励", async () => {
    const user = userEvent.setup()
    renderPage()

    const all = await screen.findByRole("button", { name: /一键领取全部/ })
    await user.click(all)

    await waitFor(() => expect(api.claimAllPointsRewards).toHaveBeenCalled())
    expect(await screen.findByText(/已一键领取 2 项，共 \+250 积分/)).toBeInTheDocument()
  })

  it("签到领取调用云端并刷新余额", async () => {
    const user = userEvent.setup()
    api.claimCheckin.mockResolvedValue({ ...checkin, status: "checked_in", checked_in_today: true, granted_amount: 150 })
    renderPage()

    const checkinCard = (await screen.findByText("每日签到")).closest("section") as HTMLElement
    const button = within(checkinCard).getByRole("button", { name: /签到领取/ })
    await user.click(button)

    await waitFor(() => expect(api.claimCheckin).toHaveBeenCalled())
    expect(await screen.findByText(/签到成功，\+150 积分已到账/)).toBeInTheDocument()
    expect(api.getPointsAccount).toHaveBeenCalled()
  })

  it("云端未登录时提示先登录云端账号", async () => {
    const { ApiError } = await import("@/lib/api")
    api.getPointsAccount.mockRejectedValue(new ApiError("请先登录云端账号", 401, "CLOUD_NOT_LOGGED_IN"))
    renderPage()

    expect(await screen.findByText("请先登录云端账号")).toBeInTheDocument()
    expect(screen.queryByText("做任务领积分")).not.toBeInTheDocument()
  })

  it("自定义金额按元输入、按分提交报价（云端 min/max/step 是分）", async () => {
    const user = userEvent.setup()
    const openSpy = vi.spyOn(window, "open").mockReturnValue({} as Window)
    api.getMallCapabilities.mockResolvedValue({
      purchase_enabled: true,
      payment_enabled: true,
      channel: "alipay",
      sandbox: false,
      disabled_reason: null,
      single_purchase: { min_amount_cny: 100, max_amount_cny: 50000, step_cny: 100, rate_points_per_yuan: 500 },
    })
    api.getMallProducts.mockResolvedValue([
      {
        sku: "POINTS_SINGLE",
        title: "自定义积分充值",
        description: null,
        kind: "single",
        tier: null,
        price_cny: 100,
        points_amount: 500,
        validity_days: 0,
        discount_label: null,
        is_test: false,
        version: 1,
      },
    ])
    api.quoteMallOrder.mockResolvedValue({
      sku: "POINTS_SINGLE",
      amount_cny: 100,
      points_amount: 500,
      product_version: 1,
      quote_token: "q-1",
      expires_at: "2026-12-19T10:10:00+08:00",
      min_amount_cny: 100,
      max_amount_cny: 50000,
      step_cny: 100,
    })
    api.createMallOrder.mockResolvedValue({
      order_no: "R1",
      title: "自定义积分充值",
      sku: "POINTS_SINGLE",
      price_cny: 100,
      points_amount: 500,
      validity_days: 0,
      status: "CREATED",
      pay_state: "CREATED",
      credit_state: "NOT_CREDITED",
      created_at: "2026-12-19T10:00:00+08:00",
      expires_at: "2026-12-19T10:20:00+08:00",
      pay_channel: "alipay",
    })
    api.payMallOrder.mockResolvedValue({
      order_no: "R1",
      channel: "alipay",
      sandbox: false,
      pay_url: "https://openapi.alipay.com/gateway.do?charset=utf-8",
      credited: false,
    })
    renderPage()

    const input = await screen.findByLabelText("充值金额（元）")
    await user.type(input, "1")
    await user.click(screen.getByRole("button", { name: /按金额充值/ }))

    await waitFor(() => expect(api.quoteMallOrder).toHaveBeenCalledWith("POINTS_SINGLE", 100))
    expect(api.createMallOrder).toHaveBeenCalledWith(expect.objectContaining({ amount_cny: 100, quote_token: "q-1" }))
    expect(openSpy).toHaveBeenCalledWith("https://openapi.alipay.com/gateway.do?charset=utf-8", "_blank")
    expect(screen.getByRole("link", { name: "点此打开支付宝收银台" })).toHaveAttribute(
      "href",
      "https://openapi.alipay.com/gateway.do?charset=utf-8",
    )
    openSpy.mockRestore()
  })
})
