import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter } from "react-router-dom"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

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
    getPointsSources: vi.fn(),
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

const PAY_URL = "https://openapi.alipay.com/gateway.do?charset=utf-8"

function futureIso(minutes = 30): string {
  return new Date(Date.now() + minutes * 60_000).toISOString()
}

function activeCapabilities(): pointsApi.MallCapabilities {
  return {
    purchase_enabled: true,
    payment_enabled: true,
    channel: "alipay",
    sandbox: false,
    disabled_reason: null,
    single_purchase: { min_amount_cny: 100, max_amount_cny: 50000, step_cny: 100, rate_points_per_yuan: 500 },
  }
}

const packageProduct: pointsApi.MallProduct = {
  sku: "POINTS_PACK_5000",
  title: "5000 积分包",
  description: null,
  kind: "package",
  tier: 5000,
  price_cny: 990,
  points_amount: 5000,
  validity_days: 0,
  discount_label: null,
  is_test: false,
  version: 1,
}

function pendingOrder(overrides: Partial<pointsApi.MallOrder> = {}): pointsApi.MallOrder {
  return {
    order_no: "R1",
    title: "5000 积分包",
    sku: "POINTS_PACK_5000",
    price_cny: 990,
    points_amount: 5000,
    validity_days: 0,
    status: "CREATED",
    pay_state: "CREATED",
    credit_state: "NOT_CREDITED",
    created_at: "2026-12-20T10:00:00+08:00",
    expires_at: futureIso(),
    pay_channel: "alipay",
    ...overrides,
  }
}

function mockPackageRecharge(order: pointsApi.MallOrder = pendingOrder()) {
  api.getMallCapabilities.mockResolvedValue(activeCapabilities())
  api.getMallProducts.mockResolvedValue([packageProduct])
  api.getMallOrders.mockResolvedValue({ total: 1, items: [order] })
  api.createMallOrder.mockResolvedValue(order)
  api.payMallOrder.mockResolvedValue({
    order_no: order.order_no,
    channel: "alipay",
    sandbox: false,
    pay_url: PAY_URL,
    credited: false,
  })
  return order
}

function expectPayLink() {
  const link = screen.getByRole("link", { name: "点此打开支付宝收银台" })
  expect(link).toHaveAttribute("href", PAY_URL)
  return link
}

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
  api.getPointsSources.mockResolvedValue({
    exists: true,
    wallet_enabled: true,
    currency: "POINTS",
    totals: { balance: 300, frozen_amount: 0, available: 300 },
    sources: [],
    unknown_source_types: [],
    expiring: { within_days: 30, earliest_expire_at: null, same_day_total: 0, has_no_expiry_batches: false, items: [] },
  })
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


afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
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
      expires_at: futureIso(),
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
    expect(openSpy).toHaveBeenCalledWith(PAY_URL, "_blank")
    expect(await screen.findByRole("link", { name: "点此打开支付宝收银台" })).toHaveAttribute("href", PAY_URL)
    expect(await screen.findByText(/已在新标签页打开支付宝收银台/)).toBeInTheDocument()
  })
  it("桌面端通过系统浏览器打开收银台，不依赖 window.open 返回值", async () => {
    const user = userEvent.setup()
    const openExternal = vi.fn().mockResolvedValue(true)
    vi.stubGlobal("zhishi", { isElectron: true, openExternal })
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null)
    mockPackageRecharge()
    renderPage()

    await user.click(await screen.findByRole("button", { name: "立即充值" }))

    await waitFor(() => expect(openExternal).toHaveBeenCalledWith(PAY_URL))
    expect(openSpy).not.toHaveBeenCalled()
    expect(await screen.findByText(/已在系统浏览器打开支付宝收银台/)).toBeInTheDocument()
    expectPayLink()
  })

  it("旧版桌面端没有 openExternal 时仍交给系统浏览器，不误判为被拦截", async () => {
    const user = userEvent.setup()
    vi.stubGlobal("zhishi", { isElectron: true })
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null)
    mockPackageRecharge()
    renderPage()

    await user.click(await screen.findByRole("button", { name: "立即充值" }))

    await waitFor(() => expect(openSpy).toHaveBeenCalledWith(PAY_URL, "_blank"))
    expect(await screen.findByText(/已在系统浏览器打开支付宝收银台/)).toBeInTheDocument()
    expect(screen.queryByText(/未能自动打开支付宝收银台/)).toBeNull()
    expectPayLink()
  })

  it("原生移动端用 _system 交给系统浏览器，不在应用内覆盖页面", async () => {
    const user = userEvent.setup()
    vi.stubGlobal("Capacitor", { isNativePlatform: () => true })
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null)
    mockPackageRecharge()
    renderPage()

    await user.click(await screen.findByRole("button", { name: "立即充值" }))

    await waitFor(() => expect(openSpy).toHaveBeenCalledWith(PAY_URL, "_system"))
    expect(await screen.findByText(/已在系统浏览器打开支付宝收银台/)).toBeInTheDocument()
    expectPayLink()
  })

  it("网页端新窗口被拦截时不跳转当前页，提示并保留手动链接", async () => {
    const user = userEvent.setup()
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null)
    mockPackageRecharge()
    renderPage()
    const hrefBefore = window.location.href

    await user.click(await screen.findByRole("button", { name: "立即充值" }))

    await waitFor(() => expect(openSpy).toHaveBeenCalledWith(PAY_URL, "_blank"))
    expect(await screen.findByText(/未能自动打开支付宝收银台/)).toBeInTheDocument()
    expect(expectPayLink()).toHaveAttribute("target", "_blank")
    expect(window.location.href).toBe(hrefBefore)
  })

  it("支付后返回客户端立即查单，到账后自动清除链接并刷新余额", async () => {
    const user = userEvent.setup()
    vi.spyOn(window, "open").mockReturnValue({} as Window)
    const order = mockPackageRecharge()
    renderPage()

    await user.click(await screen.findByRole("button", { name: "立即充值" }))
    expect(await screen.findByText(/已在新标签页打开支付宝收银台/)).toBeInTheDocument()
    expectPayLink()
    const balanceCalls = api.getPointsAccount.mock.calls.length

    // 已支付但积分尚未到账：先清掉收银台链接，继续等入账，不刷新余额
    api.getMallOrder.mockResolvedValue(
      pendingOrder({ status: "PAID", pay_state: "PAID", credit_state: "NOT_CREDITED" }),
    )
    await act(async () => {
      window.dispatchEvent(new Event("focus"))
    })
    expect(await screen.findByText("订单已支付，积分到账确认中…")).toBeInTheDocument()
    expect(screen.queryByRole("link", { name: "点此打开支付宝收银台" })).toBeNull()
    expect(api.getMallOrder).toHaveBeenCalledWith(order.order_no)
    expect(api.getPointsAccount.mock.calls.length).toBe(balanceCalls)

    // 积分到账：切回页面（visibilitychange）立即查单，提示成功并自动刷新余额
    api.getMallOrder.mockResolvedValue(
      pendingOrder({ status: "PAID", pay_state: "PAID", credit_state: "CREDITED" }),
    )
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"))
    })
    expect(await screen.findByText("订单已支付成功，积分已到账")).toBeInTheDocument()
    await waitFor(() => expect(api.getPointsAccount.mock.calls.length).toBe(balanceCalls + 1))
  })

  it("取消订单后立即清除手动支付链接", async () => {
    const user = userEvent.setup()
    vi.spyOn(window, "open").mockReturnValue({} as Window)
    const order = mockPackageRecharge()
    renderPage()

    await user.click(await screen.findByRole("button", { name: "立即充值" }))
    expect(await screen.findByText(/已在新标签页打开支付宝收银台/)).toBeInTheDocument()
    expectPayLink()
    await waitFor(() => expect(api.getMallOrders.mock.calls.length).toBeGreaterThanOrEqual(2))

    api.cancelMallOrder.mockResolvedValue({ ok: true })
    api.getMallOrders.mockResolvedValue({
      total: 1,
      items: [pendingOrder({ status: "CLOSED", pay_state: "CLOSED" })],
    })
    await user.click(screen.getByRole("button", { name: "取消订单" }))

    await waitFor(() => expect(api.cancelMallOrder).toHaveBeenCalledWith(order.order_no))
    expect(await screen.findByText("订单已取消")).toBeInTheDocument()
    expect(screen.queryByRole("link", { name: "点此打开支付宝收银台" })).toBeNull()
    expect(screen.getByText(/^已关闭/)).toBeInTheDocument()
  })

  it("支付会话订单关闭后清除手动支付链接", async () => {
    const user = userEvent.setup()
    vi.spyOn(window, "open").mockReturnValue({} as Window)
    mockPackageRecharge()
    renderPage()

    await user.click(await screen.findByRole("button", { name: "立即充值" }))
    expect(await screen.findByRole("link", { name: "点此打开支付宝收银台" })).toBeInTheDocument()

    api.getMallOrder.mockResolvedValue(pendingOrder({ status: "CLOSED", pay_state: "CLOSED" }))
    await act(async () => {
      window.dispatchEvent(new Event("focus"))
    })

    expect(await screen.findByText("订单已关闭，支付链接已失效")).toBeInTheDocument()
    expect(screen.queryByRole("link", { name: "点此打开支付宝收银台" })).toBeNull()
  })

  it("发起支付后自动轮询订单状态，到账后自动更新余额", async () => {
    vi.useFakeTimers()
    vi.spyOn(window, "open").mockReturnValue({} as Window)
    mockPackageRecharge()
    api.getMallOrder.mockResolvedValue(
      pendingOrder({ status: "PAID", pay_state: "PAID", credit_state: "CREDITED" }),
    )
    renderPage()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "立即充值" }))
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(api.payMallOrder).toHaveBeenCalledWith("R1")
    const balanceCalls = api.getPointsAccount.mock.calls.length

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000)
    })

    expect(api.getMallOrder).toHaveBeenCalledWith("R1")
    expect(screen.getByText("订单已支付成功，积分已到账")).toBeInTheDocument()
    expect(screen.queryByRole("link", { name: "点此打开支付宝收银台" })).toBeNull()
    expect(api.getPointsAccount.mock.calls.length).toBe(balanceCalls + 1)
  })

  it("支付链接到期后自动清除，不必等下一次刷新", async () => {
    vi.useFakeTimers()
    vi.spyOn(window, "open").mockReturnValue({} as Window)
    const order = pendingOrder({ expires_at: futureIso(1) })
    mockPackageRecharge(order)
    // 轮询查询挂起，单独验证客户端到期定时器会清除链接
    api.getMallOrder.mockImplementation(() => new Promise(() => {}))
    renderPage()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "立即充值" }))
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(screen.getByRole("link", { name: "点此打开支付宝收银台" })).toBeInTheDocument()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000)
    })

    expect(screen.getByText("支付链接已过期，请重新发起充值")).toBeInTheDocument()
    expect(screen.queryByRole("link", { name: "点此打开支付宝收银台" })).toBeNull()
  })

  it("展示积分有效期与临期批次", async () => {
    api.getPointsSources.mockResolvedValue({
      exists: true,
      wallet_enabled: true,
      currency: "POINTS",
      sources: [],
      expiring: {
        within_days: 30,
        earliest_expire_at: "2026-12-29",
        same_day_total: 2000,
        has_no_expiry_batches: true,
        items: [
          { batch_id: 11, source_type: "GIFT", remaining_amount: 1800, frozen_amount: 200, expire_at: "2026-12-29T10:00:00+08:00" },
        ],
      },
    })
    renderPage()

    expect(await screen.findByText("积分有效期")).toBeInTheDocument()
    expect(await screen.findByText(/最早 2026\/12\/29 到期，当日共 2,000 积分/)).toBeInTheDocument()
    expect(screen.getByText("赠送 · 2026/12/29 到期")).toBeInTheDocument()
    expect(screen.getByText("其中 200 积分受冻结保护，暂不清扫")).toBeInTheDocument()
    expect(screen.getByText("2,000 积分")).toBeInTheDocument()
  })

  it("充值积分长期有效时给出空态说明", async () => {
    api.getPointsSources.mockResolvedValue({
      exists: true,
      wallet_enabled: true,
      currency: "POINTS",
      sources: [],
      expiring: { within_days: 30, earliest_expire_at: null, same_day_total: 0, has_no_expiry_batches: true, items: [] },
    })
    renderPage()

    expect(await screen.findByText("当前没有即将到期的积分（充值积分长期有效）")).toBeInTheDocument()
  })

  it("展示已到期待清扫与冻结保护金额", async () => {
    api.getPointsAccount.mockResolvedValue({ ...wallet, expired_to_sweep: 300, frozen_protected: 50 })
    renderPage()

    expect(await screen.findByText(/300 积分已到期，将于下次清扫时失效（不计入可用积分）/)).toBeInTheDocument()
    expect(screen.getByText(/另有 50 积分已到期，但因任务冻结仍受保护/)).toBeInTheDocument()
  })
})
