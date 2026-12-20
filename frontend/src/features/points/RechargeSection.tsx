import { useCallback, useEffect, useState } from "react"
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

/**
 * 打开支付宝收银台：优先新标签打开；被浏览器拦截时退回当前页跳转。
 * 注意不要在 window.open 的 features 里传 noopener——带 noopener 时规范规定返回 null，
 * 会导致误以为被拦截，进而同时把当前页也跳到支付宝（开两个支付页）。
 */
function openPayUrl(url: string): boolean {
  const opened = window.open(url, "_blank")
  if (!opened) {
    window.location.assign(url)
    return false
  }
  try {
    opened.opener = null
  } catch {
    // 跨域窗口可能禁止改写 opener；noopener 等效保护失败不影响收银台打开
  }
  return true
}

function orderSettled(order: MallOrder): boolean {
  return order.pay_state === "PAID" && order.credit_state === "CREDITED"
}

/** 积分充值：套餐 / 自定义金额（服务端报价）→ 幂等下单 → 支付宝收银台；含订单列表与继续支付/取消。 */
export function RechargeSection({ onBalanceChanged }: { onBalanceChanged?: () => void }) {
  const [capabilities, setCapabilities] = useState<MallCapabilities | null>(null)
  const [products, setProducts] = useState<MallProduct[]>([])
  const [orders, setOrders] = useState<MallOrder[]>([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")
  const [payUrl, setPayUrl] = useState("")
  const [busy, setBusy] = useState<string>("")
  const [amount, setAmount] = useState("")
  const [ordersBusy, setOrdersBusy] = useState(false)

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

  const refreshOrders = async () => {
    if (ordersBusy) return
    setOrdersBusy(true)
    try {
      const list = await getMallOrders(0, 10)
      setOrders(list.items)
      setTotal(list.total)
      if (list.items.some(orderSettled)) onBalanceChanged?.()
    } catch (err) {
      setNotice(`刷新订单失败：${textOf(err)}`)
    } finally {
      setOrdersBusy(false)
    }
  }

  const checkOrder = async (orderNo: string) => {
    try {
      const order = await getMallOrder(orderNo)
      setOrders((current) => current.map((item) => (item.order_no === orderNo ? order : item)))
      if (orderSettled(order)) {
        setNotice("订单已支付成功，积分已到账")
        onBalanceChanged?.()
      } else if (order.pay_state === "PAID" && order.credit_state !== "CREDITED") {
        setNotice("订单已支付，积分到账确认中，请稍后再刷新")
      } else {
        setNotice(`订单状态：${PAY_STATE_LABEL[order.pay_state] ?? order.pay_state}`)
      }
    } catch (err) {
      setNotice(`查询订单失败：${textOf(err)}`)
    }
  }

  const startPayment = async (orderNo: string) => {
    if (busy) return
    setBusy(orderNo)
    setNotice("")
    setPayUrl("")
    try {
      const intent = await payMallOrder(orderNo)
      const url = verifyPayUrl(orderNo, intent)
      setPayUrl(url)
      const opened = openPayUrl(url)
      setNotice(
        opened
          ? "已打开支付宝收银台；完成支付后回到这里点「刷新订单」。"
          : "正在跳转支付宝收银台；完成支付后回到这里点「刷新订单」。",
      )
      await refreshOrders()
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
      await startPayment(order.order_no)
      void refreshOrders()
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
      await startPayment(order.order_no)
      void refreshOrders()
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
      setNotice("订单已取消")
      await refreshOrders()
    } catch (err) {
      setNotice(`取消失败：${textOf(err)}`)
    } finally {
      setBusy("")
    }
  }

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
      {payUrl && (
        <p className="flex flex-wrap items-center gap-2 rounded-lg border border-sea/20 bg-sea-subtle px-3 py-2 text-[13px] text-ink-soft">
          没弹出支付宝收银台？
          <a
            href={payUrl}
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
                  const pending = order.pay_state === "CREATED" || order.pay_state === "PAYING"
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
                              onClick={() => void startPayment(order.order_no)}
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
