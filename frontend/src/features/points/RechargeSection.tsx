import { useCallback, useEffect, useRef, useState } from "react"
import { Coins, Loader2, RefreshCw } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { ApiError } from "@/lib/api"
import {
  cancelMallOrder,
  createMallOrder,
  getMallCapabilities,
  getMallOrders,
  getMallOrder,
  getMallProducts,
  payMallOrder,
  quoteMallOrder,
  verifyPayUrl,
  type MallCapabilities,
  type MallOrder,
  type MallProduct,
} from "@/lib/pointsCenter"
import { openPayUrl } from "./payOpen"

const DISABLED_REASON: Record<string, string> = {
  MALL_DISABLED: "积分商城暂未开启",
  REALPAY_DISABLED: "在线支付暂未开启",
  ACCOUNT_NOT_ALLOWED: "当前账号暂未开放充值",
  CHANNEL_NOT_READY: "支付通道尚未就绪",
  RECHARGE_PAUSED: "充值功能暂时维护中",
}

const PAY_STATE_LABEL: Record<string, string> = {
  CREATED: "待支付",
  PAYING: "支付中",
  PAID: "已支付",
  CLOSED: "已关闭",
  FAILED: "支付失败",
  REFUNDED: "已退款",
}

const PAYMENT_POLL_INTERVAL_MS = 5000
const PAYMENT_POLL_WINDOW_MS = 15 * 60 * 1000

type SnapshotSource = "poll" | "resume" | "manual" | "quiet"

interface PaymentSession {
  orderNo: string
  url: string
  expiresAt: string | null
}

function textOf(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "操作失败，请稍后再试"
}

function yuan(cents: number): string {
  const value = cents / 100
  return `¥${Number.isInteger(value) ? value.toFixed(0) : value.toFixed(2)}`
}

function newIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID()
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")
}

function orderSettled(order: MallOrder): boolean {
  return order.pay_state === "PAID" && order.credit_state === "CREDITED"
}

function orderExpired(order: MallOrder, now = Date.now()): boolean {
  if (order.pay_state !== "CREATED" && order.pay_state !== "PAYING") return false
  if (!order.expires_at) return false
  const expiresAt = Date.parse(order.expires_at)
  return Number.isFinite(expiresAt) && expiresAt <= now
}

function isAwaitingPayment(order: MallOrder, now = Date.now()): boolean {
  if (order.pay_state !== "CREATED" && order.pay_state !== "PAYING") return false
  if (!order.expires_at) return true
  const expiresAt = Date.parse(order.expires_at)
  return !Number.isFinite(expiresAt) || expiresAt > now
}

/** 积分充值：套餐 / 自定义金额（服务端报价）→ 幂等下单 → 支付宝收银台；含订单列表、继续支付/取消与自动查单。 */
export function RechargeSection({ onBalanceChanged }: { onBalanceChanged?: () => void }) {
  const [capabilities, setCapabilities] = useState<MallCapabilities | null>(null)
  const [products, setProducts] = useState<MallProduct[]>([])
  const [orders, setOrders] = useState<MallOrder[]>([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")
  const [payment, setPayment] = useState<PaymentSession | null>(null)
  const [busy, setBusy] = useState<string>("")
  const [amount, setAmount] = useState("")
  const [ordersBusy, setOrdersBusy] = useState(false)

  const paymentRef = useRef<PaymentSession | null>(null)
  const ordersBusyRef = useRef(false)
  const settledNotifiedRef = useRef<Set<string>>(new Set())

  const applyPayment = useCallback((next: PaymentSession | null) => {
    paymentRef.current = next
    setPayment(next)
  }, [])

  const load = useCallback(async (showSpinner = true) => {
    if (showSpinner) setLoading(true)
    setError("")
    try {
      const [cap, items, list] = await Promise.all([
        getMallCapabilities(),
        getMallProducts(),
        getMallOrders(0, 10),
      ])
      setCapabilities(cap)
      setProducts(items)
      setOrders(list.items)
      setTotal(list.total)
    } catch (err) {
      setError(textOf(err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  /**
   * 把一次订单快照同步到列表与支付会话：
   * - 已支付且到账：清掉收银台链接，刷新积分余额，只提示/刷新一次；
   * - 已支付待入账：先清掉链接（不能再付），继续保留轮询直到到账；
   * - 已关闭/失败/退款/过期：清掉链接，避免用户再点失效链接；
   * - 仍待支付：只更新状态与链接有效期，不覆盖“已在浏览器打开收银台”的提示。
   */
  const handleOrderSnapshot = useCallback(
    (order: MallOrder, source: SnapshotSource = "manual") => {
      setOrders((current) => {
        const exists = current.some((item) => item.order_no === order.order_no)
        return exists
          ? current.map((item) => (item.order_no === order.order_no ? order : item))
          : [order, ...current]
      })

      const active = paymentRef.current?.orderNo === order.order_no ? paymentRef.current : null
      const settled = orderSettled(order)
      const paidUncredited = order.pay_state === "PAID" && !settled
      const awaiting = isAwaitingPayment(order)

      if (settled) {
        if (active) applyPayment(null)
        if (!settledNotifiedRef.current.has(order.order_no)) {
          settledNotifiedRef.current.add(order.order_no)
          setNotice("订单已支付成功，积分已到账")
          onBalanceChanged?.()
        } else if (source !== "quiet") {
          setNotice("订单已支付成功，积分已到账")
        }
        return
      }

      if (paidUncredited) {
        if (active && active.url) applyPayment({ ...active, url: "" })
        if (source !== "quiet") setNotice("订单已支付，积分到账确认中…")
        return
      }

      if (!awaiting) {
        if (active) applyPayment(null)
        if (source !== "quiet") {
          if (orderExpired(order)) {
            setNotice(active ? "支付链接已过期，请重新发起充值" : "订单已过期")
          } else if (active) {
            setNotice(`订单${PAY_STATE_LABEL[order.pay_state] ?? order.pay_state}，支付链接已失效`)
          } else {
            setNotice(`订单状态：${PAY_STATE_LABEL[order.pay_state] ?? order.pay_state}`)
          }
        }
        return
      }

      if (active && order.expires_at && active.expiresAt !== order.expires_at) {
        applyPayment({ ...active, expiresAt: order.expires_at })
      }
      if (source === "manual") {
        setNotice(`订单状态：${PAY_STATE_LABEL[order.pay_state] ?? order.pay_state}`)
      }
    },
    [applyPayment, onBalanceChanged],
  )

  const refreshOrders = async (options?: { quiet?: boolean }) => {
    if (ordersBusyRef.current) return
    ordersBusyRef.current = true
    setOrdersBusy(true)
    try {
      const list = await getMallOrders(0, 10)
      setOrders(list.items)
      setTotal(list.total)
      const activeNo = paymentRef.current?.orderNo
      if (activeNo) {
        const active = list.items.find((item) => item.order_no === activeNo)
        if (active) {
          handleOrderSnapshot(active, options?.quiet ? "quiet" : "manual")
        } else if (!options?.quiet) {
          try {
            handleOrderSnapshot(await getMallOrder(activeNo), "manual")
          } catch {
            // 单查失败时保留现有链接，等待自动轮询或用户再次刷新
          }
        }
      }
    } catch (err) {
      if (!options?.quiet) setNotice(`刷新订单失败：${textOf(err)}`)
    } finally {
      ordersBusyRef.current = false
      setOrdersBusy(false)
    }
  }

  const checkOrder = async (orderNo: string) => {
    setNotice("")
    try {
      const order = await getMallOrder(orderNo)
      handleOrderSnapshot(order, "manual")
    } catch (err) {
      setNotice(`查询订单失败：${textOf(err)}`)
    }
  }

  const startPayment = async (orderNo: string, expiresAt?: string | null) => {
    if (busy) return
    setBusy(orderNo)
    setNotice("")
    applyPayment(null)
    try {
      const intent = await payMallOrder(orderNo)
      const url = verifyPayUrl(orderNo, intent)
      const orderExpiresAt = expiresAt ?? orders.find((item) => item.order_no === orderNo)?.expires_at ?? null
      applyPayment({ orderNo, url, expiresAt: orderExpiresAt })
      const channel = await openPayUrl(url)
      setNotice(
        channel === "system-browser"
          ? "已在系统浏览器打开支付宝收银台；支付完成后返回这里会自动查询到账。"
          : channel === "new-tab"
            ? "已在新标签页打开支付宝收银台；支付完成后返回这里会自动查询到账。"
            : "未能自动打开支付宝收银台，请点下方链接手动打开；支付完成后会自动查询到账。",
      )
      await refreshOrders({ quiet: true })
    } catch (err) {
      if (err instanceof ApiError && err.message) setNotice(`发起支付失败：${err.message}`)
      else setNotice(`发起支付失败：${textOf(err)}`)
    } finally {
      setBusy("")
    }
  }

  const buyProduct = async (product: MallProduct) => {
    if (busy) return
    if (!capabilities?.purchase_enabled) {
      setNotice(DISABLED_REASON[capabilities?.disabled_reason ?? ""] ?? "当前暂不可充值")
      return
    }
    setBusy(`buy:${product.sku}`)
    setNotice("")
    try {
      const order = await createMallOrder({
        sku: product.sku,
        idempotency_key: newIdempotencyKey(),
        ...(product.kind === "single" ? { amount_cny: product.price_cny } : {}),
      })
      await startPayment(order.order_no, order.expires_at)
    } catch (err) {
      setNotice(`下单失败：${textOf(err)}`)
    } finally {
      setBusy("")
    }
  }

  const singleProduct = products.find((product) => product.kind === "single")
  const packages = products.filter((product) => product.kind !== "single")

  const buyCustomAmount = async () => {
    if (busy || !singleProduct || !capabilities) return
    if (!capabilities.purchase_enabled) {
      setNotice(DISABLED_REASON[capabilities.disabled_reason ?? ""] ?? "当前暂不可充值")
      return
    }
    const value = Number(amount)
    const single = capabilities.single_purchase
    // 云端 single_purchase 的 min/max/step 与 quote 入参都以「分」为单位（如 100 = ¥1）。
    const cents = Math.round(value * 100)
    if (!Number.isFinite(value) || !Number.isInteger(value) || cents < single.min_amount_cny || cents > single.max_amount_cny) {
      setNotice(`请输入 ${yuan(single.min_amount_cny)} – ${yuan(single.max_amount_cny)} 的整数金额`)
      return
    }
    if (cents % single.step_cny !== 0) {
      setNotice(`金额需为 ${yuan(single.step_cny)} 的整数倍`)
      return
    }
    setBusy("custom")
    setNotice("")
    try {
      const quote = await quoteMallOrder(singleProduct.sku, cents)
      const order = await createMallOrder({
        sku: singleProduct.sku,
        idempotency_key: newIdempotencyKey(),
        amount_cny: quote.amount_cny,
        quote_token: quote.quote_token,
      })
      await startPayment(order.order_no, order.expires_at)
    } catch (err) {
      setNotice(`下单失败：${textOf(err)}`)
    } finally {
      setBusy("")
    }
  }

  const cancelOrder = async (orderNo: string) => {
    if (busy) return
    setBusy(`cancel:${orderNo}`)
    setNotice("")
    try {
      await cancelMallOrder(orderNo)
      if (paymentRef.current?.orderNo === orderNo) applyPayment(null)
      setNotice("订单已取消")
      await refreshOrders({ quiet: true })
    } catch (err) {
      setNotice(`取消失败：${textOf(err)}`)
    } finally {
      setBusy("")
    }
  }

  const paymentOrderNo = payment?.orderNo ?? ""
  const paymentUrl = payment?.url ?? ""
  const paymentExpiresAt = payment?.expiresAt ?? ""

  // 发起支付后自动查单：页面可见时定时查询；用户切回/聚焦客户端（从浏览器回来）立即查一次。
  // 到账后由 handleOrderSnapshot 清掉支付会话并刷新余额；已支付待入账时继续保持轮询直到到账。
  useEffect(() => {
    if (!paymentOrderNo) return
    let disposed = false
    let inFlight = false
    let timer: number | null = null
    const startedAt = Date.now()

    const check = async (trigger: "poll" | "resume") => {
      if (disposed || inFlight) return
      if (trigger === "poll" && typeof document !== "undefined" && document.visibilityState === "hidden") return
      inFlight = true
      try {
        const order = await getMallOrder(paymentOrderNo)
        if (!disposed) handleOrderSnapshot(order, trigger === "resume" ? "resume" : "poll")
      } catch {
        // 自动查询失败时保持静默，下一次轮询或用户回到页面时重试
      } finally {
        inFlight = false
      }
    }

    const schedule = () => {
      if (disposed) return
      timer = window.setTimeout(() => {
        void check("poll").finally(() => {
          if (!disposed && Date.now() - startedAt < PAYMENT_POLL_WINDOW_MS) schedule()
        })
      }, PAYMENT_POLL_INTERVAL_MS)
    }
    schedule()

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") void check("resume")
    }
    const onFocus = () => {
      void check("resume")
    }
    document.addEventListener("visibilitychange", onVisibilityChange)
    window.addEventListener("focus", onFocus)
    return () => {
      disposed = true
      if (timer !== null) window.clearTimeout(timer)
      document.removeEventListener("visibilitychange", onVisibilityChange)
      window.removeEventListener("focus", onFocus)
    }
  }, [handleOrderSnapshot, paymentOrderNo])

  // 客户端侧兜底：收银台链接到期即清除，不必等下一次轮询或用户手动刷新。
  useEffect(() => {
    if (!paymentOrderNo || !paymentUrl || !paymentExpiresAt) return
    const expiresAt = Date.parse(paymentExpiresAt)
    if (!Number.isFinite(expiresAt)) return
    const expire = () => {
      const current = paymentRef.current
      if (current?.orderNo !== paymentOrderNo || !current.url) return
      applyPayment(null)
      setNotice("支付链接已过期，请重新发起充值")
    }
    const remaining = expiresAt - Date.now()
    if (remaining <= 0) {
      expire()
      return
    }
    const timer = window.setTimeout(expire, Math.min(remaining, 2_147_000_000))
    return () => window.clearTimeout(timer)
  }, [applyPayment, paymentExpiresAt, paymentOrderNo, paymentUrl])

  const disabledReason = capabilities && !capabilities.purchase_enabled
    ? DISABLED_REASON[capabilities.disabled_reason ?? ""] ?? "当前暂不可充值"
    : ""

  return (
    <section aria-label="积分充值" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-[16px] font-semibold text-ink">积分充值</h2>
          <p className="mt-0.5 text-[12.5px] text-ink-soft">支付确认后积分自动到账；价格与到账积分以服务端为准</p>
        </div>
      </div>

      {loading && !capabilities && <p role="status" className="text-[13px] text-ink-soft">正在读取充值信息…</p>}
      {error && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-danger/25 bg-danger/5 px-3 py-2 text-[13px] text-danger">
          <span role="status">充值信息读取失败：{error}</span>
          <Button type="button" variant="outline" size="sm" onClick={() => void load()}>
            重新读取
          </Button>
        </div>
      )}
      {disabledReason && (
        <p role="status" className="rounded-lg bg-surface-subtle px-3 py-2 text-[13px] text-ink-soft">
          {disabledReason}
          {capabilities?.disabled_reason ? `（${capabilities.disabled_reason}）` : ""}
        </p>
      )}
      {notice && (
        <p role="status" className="rounded-lg bg-surface-subtle px-3 py-2 text-[13px] text-ink-soft">
          {notice}
        </p>
      )}
      {payment?.url && (
        <p className="flex flex-wrap items-center gap-2 rounded-lg border border-sea/20 bg-sea-subtle px-3 py-2 text-[13px] text-ink-soft">
          没打开支付宝收银台？
          <a
            href={payment.url}
            target="_blank"
            rel="noopener noreferrer"
            className="font-medium text-sea underline underline-offset-2 hover:text-sea/80"
          >
            点此打开支付宝收银台
          </a>
        </p>
      )}

      {capabilities && (
        <>
          {packages.length > 0 && (
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {packages.map((product) => (
                <div key={product.sku} className="flex flex-col justify-between gap-3 rounded-[16px] border border-line-light bg-surface p-4">
                  <div>
                    <div className="flex items-start justify-between gap-2">
                      <h3 className="text-[14px] font-semibold text-ink">{product.title}</h3>
                      {product.discount_label && (
                        <span className="shrink-0 rounded-full bg-sea-subtle px-2 py-0.5 text-[11.5px] font-medium text-sea">
                          {product.discount_label}
                        </span>
                      )}
                    </div>
                    {product.description && <p className="mt-1 text-[12.5px] leading-relaxed text-ink-soft">{product.description}</p>}
                    <p className="mt-2 text-[13px] tabular-nums text-ink">
                      <span className="font-semibold">{product.points_amount.toLocaleString("zh-CN")} 积分</span>
                      {product.validity_days > 0 && <span className="ml-2 text-ink-soft">{product.validity_days} 天内有效</span>}
                    </p>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[16px] font-semibold tabular-nums text-ink">{yuan(product.price_cny)}</span>
                    <Button
                      type="button"
                      size="sm"
                      disabled={Boolean(busy) || !capabilities.purchase_enabled}
                      onClick={() => void buyProduct(product)}
                    >
                      {busy === `buy:${product.sku}` ? "处理中…" : "立即充值"}
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {singleProduct && (
            <div className="rounded-[16px] border border-line-light bg-surface p-4">
              <p className="text-[14px] font-semibold text-ink">自定义金额</p>
              <p className="mt-1 text-[12.5px] text-ink-soft">
                单笔 {yuan(capabilities.single_purchase.min_amount_cny)} – {yuan(capabilities.single_purchase.max_amount_cny)}，按{" "}
                {capabilities.single_purchase.rate_points_per_yuan} 积分/元 计算到账积分（以云端报价为准）
              </p>
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <Input
                  type="number"
                  inputMode="numeric"
                  min={capabilities.single_purchase.min_amount_cny / 100}
                  max={capabilities.single_purchase.max_amount_cny / 100}
                  step={capabilities.single_purchase.step_cny / 100}
                  value={amount}
                  onChange={(event) => setAmount(event.target.value)}
                  placeholder="输入金额（元）"
                  aria-label="充值金额（元）"
                  className="w-40"
                />
                <Button type="button" variant="secondary" disabled={Boolean(busy) || !capabilities.purchase_enabled} onClick={() => void buyCustomAmount()}>
                  {busy === "custom" ? <Loader2 className="h-4 w-4 animate-spin" strokeWidth={2} /> : <Coins className="h-4 w-4" strokeWidth={2} />}
                  {busy === "custom" ? "处理中…" : "按金额充值"}
                </Button>
              </div>
            </div>
          )}

          <div className="rounded-[16px] border border-line-light bg-surface p-4">
            <div className="flex items-center justify-between gap-2">
              <p className="text-[14px] font-semibold text-ink">充值订单{total > 0 ? `（${total}）` : ""}</p>
              <Button type="button" variant="ghost" size="sm" disabled={ordersBusy} onClick={() => void refreshOrders()}>
                <RefreshCw className={ordersBusy ? "h-4 w-4 animate-spin" : "h-4 w-4"} strokeWidth={2} />
                刷新订单
              </Button>
            </div>
            {orders.length === 0 ? (
              <p className="mt-2 text-[13px] text-ink-soft">暂无充值订单。</p>
            ) : (
              <ul className="mt-2 divide-y divide-line-light border-t border-line-light">
                {orders.map((order) => {
                  const pending = isAwaitingPayment(order)
                  return (
                    <li key={order.order_no} className="flex flex-wrap items-center justify-between gap-2 py-3">
                      <div className="min-w-0">
                        <p className="text-[13.5px] font-medium text-ink">
                          {order.title || order.sku}
                          <span className="ml-2 text-[12.5px] font-normal tabular-nums text-ink-soft">
                            {yuan(order.price_cny)} · +{order.points_amount.toLocaleString("zh-CN")} 积分
                          </span>
                        </p>
                        <p className="mt-0.5 text-[12px] text-ink-soft">
                          {PAY_STATE_LABEL[order.pay_state] ?? order.pay_state}
                          {order.pay_state === "PAID" && order.credit_state === "CREDITED" ? " · 已到账" : ""}
                          {order.created_at ? ` · ${order.created_at.replace("T", " ").slice(0, 16)}` : ""}
                        </p>
                      </div>
                      <div className="flex items-center gap-2">
                        {pending && (
                          <>
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              disabled={Boolean(busy)}
                              onClick={() => void cancelOrder(order.order_no)}
                            >
                              {busy === `cancel:${order.order_no}` ? "取消中…" : "取消订单"}
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              disabled={Boolean(busy) || !capabilities.payment_enabled}
                              onClick={() => void startPayment(order.order_no, order.expires_at)}
                            >
                              {busy === order.order_no ? "处理中…" : "继续支付"}
                            </Button>
                          </>
                        )}
                        {!pending && (
                          <Button type="button" variant="outline" size="sm" onClick={() => void checkOrder(order.order_no)}>
                            查询状态
                          </Button>
                        )}
                      </div>
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
        </>
      )}
    </section>
  )
}
