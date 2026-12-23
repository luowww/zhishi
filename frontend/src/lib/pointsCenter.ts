/**
 * 积分中心 API（客户端本地后端代理 → 云端 zhixu）。
 *
 * 所有接口都走本地 `/api/v1/points/*`，由 `backend/src/api/points.py` 带当前账号
 * 的云端 token 转发。前端只做展示，**余额 / 可领金额 / 报价 / 订单状态以服务端为准**。
 */

import { request } from "@/lib/api"

// ── 钱包 ──────────────────────────────────────────────────────────

export interface PointsWalletSnapshot {
  display_balance: number
  balance: number
  frozen_amount: number
  available: number
  /** 已到期但尚未清扫、下轮将作废的金额（不计入 available） */
  expired_to_sweep?: number
  /** 已到期但因任务冻结受保护、暂不清扫的金额 */
  frozen_protected?: number
  version: number
  as_of: string
  currency: string
  exists: boolean
}

export interface PointsAccount extends PointsWalletSnapshot {
  user_id: number
  ledger_cursor: number
  recent_7d_daily_avg_spend?: number
}

export interface PointsLedgerItem {
  ledger_id: number
  txn_id: string
  change_type: string
  amount: number
  balance_after: number
  note: string | null
  created_at: string
}

export interface PointsLedger {
  items: PointsLedgerItem[]
  next_cursor: number | null
  has_more: boolean
}

export interface PointsSource {
  source_type: string
  book_balance?: number
  available: number
  frozen: number
  total: number
  consumed?: number
  expired?: number
}

export interface PointsExpiringBatch {
  batch_id: number
  source_type: string
  remaining_amount: number
  frozen_amount?: number
  expire_at: string | null
}

export interface PointsExpiringSummary {
  within_days?: number
  earliest_expire_at: string | null
  same_day_total?: number
  has_no_expiry_batches?: boolean
  items?: PointsExpiringBatch[]
}

export interface PointsSourceSummary {
  exists: boolean
  wallet_enabled: boolean
  currency: string
  version?: number
  as_of?: string
  server_time?: string
  totals?: { balance: number; frozen_amount: number; available: number }
  sources: PointsSource[]
  unknown_source_types?: string[]
  expiring?: PointsExpiringSummary
}

// ── 签到 ──────────────────────────────────────────────────────────

export type CheckinStatus = "available" | "checked_in" | "partial" | "capped" | "disabled"

export interface CheckinResponse {
  status: CheckinStatus
  business_date: string
  checked_in_today: boolean
  checkin_id?: number | null
  granted_amount: number
  planned_amount: number
  next_grant_amount?: number
  capped: boolean
  gift_cap?: number | null
  checked_in_at?: string | null
  wallet: PointsWalletSnapshot
  expiring: Array<{ batch_id: number; source_type: string; remaining_amount: number; expire_at: string | null }>
  server_time: string
  replayed: boolean
}

// ── 任务奖励 ──────────────────────────────────────────────────────

export type RewardTaskPeriod = "daily" | "once" | "invite"
export type RewardTaskStatus = "pending" | "claimable" | "claimed"
/** 云端 RULES 里的 task_code；未知 code 前端会跳过渲染而不是崩 */
export type RewardTaskCode =
  | "ai_chat"
  | "upload_material"
  | "generate_questions"
  | "complete_daily_plan"
  | "active_15m"
  | "active_30m"
  | "active_60m"
  | "submit_practice"
  | "open_canvas"
  | "set_goal"
  | "create_note"
  | "use_tip"

export interface RewardTask {
  task_code: RewardTaskCode | string
  period: RewardTaskPeriod
  amount: number
  status: RewardTaskStatus
  reward_id: string | null
  claim_deadline: string | null
}

export interface InvitationReward {
  reward_id: string
  amount: number
  status: "claimable" | "claimed"
  qualified_at: string
}

export interface RewardsResponse {
  business_date: string
  server_time: string
  next_reset_at: string
  active_seconds: number
  tasks: RewardTask[]
  invitations: InvitationReward[]
  next_invite_cursor: string | null
  invite_url: string | null
}

export interface RewardReceipt {
  reward_id: string
  granted_amount: number
  ledger_txn_id: string
  credited_at: string
  expire_at: string
}

export interface RewardDetail {
  reward_id: string
  amount: number
  claim_deadline: string | null
  status: "claimed" | "claimable" | "expired"
  receipt?: RewardReceipt | null
}

export interface ClaimAllResult {
  claimed_count: number
  total_granted: number
  receipts: RewardReceipt[]
}

// ── 充值 / 商城 ───────────────────────────────────────────────────

export interface MallCapabilities {
  purchase_enabled: boolean
  payment_enabled: boolean
  channel: string
  sandbox: boolean
  disabled_reason: string | null
  single_purchase: {
    min_amount_cny: number
    max_amount_cny: number
    step_cny: number
    rate_points_per_yuan: number
  }
}

export interface MallProduct {
  sku: string
  title: string
  description: string | null
  kind: "single" | "package"
  tier: number | null
  price_cny: number
  points_amount: number
  validity_days: number
  discount_label: string | null
  is_test: boolean
  version: number
}

export interface MallOrder {
  order_no: string
  title: string
  sku: string
  price_cny: number
  points_amount: number
  validity_days: number
  status: string
  pay_state: "CREATED" | "PAYING" | "PAID" | "CLOSED" | "FAILED" | "REFUNDED" | string
  credit_state: "NOT_CREDITED" | "CREDITED" | "REVERSED" | "UNKNOWN" | string
  created_at: string
  expires_at: string | null
  pay_channel: string | null
}

export interface MallOrderList {
  total: number
  items: MallOrder[]
}

export interface MallQuote {
  sku: string
  amount_cny: number
  points_amount: number
  product_version: number
  quote_token: string
  expires_at: string
  min_amount_cny: number
  max_amount_cny: number
  step_cny: number
}

export interface MallPayIntent {
  order_no: string
  channel: string
  sandbox: boolean
  pay_url: string
  credited: boolean
}

// ── 函数 ──────────────────────────────────────────────────────────

export function getPointsAccount() {
  return request<PointsAccount>("GET", "/api/v1/points/me")
}

export function getPointsLedger(cursor?: number, limit = 20) {
  const params = new URLSearchParams()
  if (cursor !== undefined) params.set("cursor", String(cursor))
  params.set("limit", String(limit))
  return request<PointsLedger>("GET", `/api/v1/points/ledger?${params.toString()}`)
}

export function getPointsSources() {
  return request<PointsSourceSummary>("GET", "/api/v1/points/sources")
}

export function getCheckinStatus() {
  return request<CheckinResponse>("GET", "/api/v1/points/checkin")
}

export function claimCheckin() {
  return request<CheckinResponse>("POST", "/api/v1/points/checkin")
}

export function getPointsRewards(inviteCursor: string | null = null) {
  const query = inviteCursor === null ? "" : `?${new URLSearchParams({ invite_cursor: inviteCursor })}`
  return request<RewardsResponse>("GET", `/api/v1/points/rewards${query}`)
}

export function getRewardDetail(rewardId: string) {
  return request<RewardDetail>("GET", `/api/v1/points/rewards/${encodeURIComponent(rewardId)}`)
}

export function claimPointsReward(rewardId: string) {
  return request<RewardReceipt & { replayed: boolean }>(
    "POST",
    `/api/v1/points/rewards/${encodeURIComponent(rewardId)}/claim`,
  )
}

export function claimAllPointsRewards() {
  return request<ClaimAllResult>("POST", "/api/v1/points/rewards/claim-all")
}

export function createPointsInviteLink() {
  return request<{ invite_url: string }>("POST", "/api/v1/points/rewards/invite-link")
}

export function getMallCapabilities() {
  return request<MallCapabilities>("GET", "/api/v1/points/mall/capabilities")
}

export function getMallProducts() {
  return request<MallProduct[]>("GET", "/api/v1/points/mall/products")
}

export function quoteMallOrder(sku: string, amountCny: number) {
  return request<MallQuote>("POST", "/api/v1/points/mall/quote", { sku, amount_cny: amountCny })
}

export function createMallOrder(body: {
  sku: string
  idempotency_key: string
  amount_cny?: number
  quote_token?: string
}) {
  return request<MallOrder>("POST", "/api/v1/points/mall/orders", body)
}

export function getMallOrders(offset = 0, limit = 10) {
  return request<MallOrderList>("GET", `/api/v1/points/mall/orders?offset=${offset}&limit=${limit}`)
}

export function getMallOrder(orderNo: string) {
  return request<MallOrder>("GET", `/api/v1/points/mall/orders/${encodeURIComponent(orderNo)}`)
}

export function cancelMallOrder(orderNo: string) {
  return request<unknown>("POST", `/api/v1/points/realpay/orders/${encodeURIComponent(orderNo)}/cancel`, {})
}

export function compensateMallOrder(orderNo: string) {
  return request<unknown>("POST", `/api/v1/points/realpay/orders/${encodeURIComponent(orderNo)}/compensate`, {})
}

export function payMallOrder(orderNo: string) {
  return request<MallPayIntent>("POST", `/api/v1/points/realpay/orders/${encodeURIComponent(orderNo)}/pay`, {})
}

/** 支付宝收银台地址校验：协议 https、域名与沙箱标记一致、路径 /gateway.do。 */
export function verifyPayUrl(orderNo: string, intent: MallPayIntent): string {
  if (intent.order_no !== orderNo) throw new Error("支付订单号不匹配")
  const url = new URL(intent.pay_url)
  const expected = intent.sandbox ? "openapi.alipaydev.com" : "openapi.alipay.com"
  if (
    url.protocol !== "https:" ||
    url.hostname !== expected ||
    url.pathname !== "/gateway.do" ||
    url.username ||
    url.password ||
    url.port
  ) {
    throw new Error("支付宝收银台地址与订单不匹配")
  }
  return intent.pay_url
}

// ── 活跃心跳（active_15m / 30m / 60m） ────────────────────────────

export interface HeartbeatResult {
  day: string
  counted_seconds: number
  effective_online_seconds: number
}

export function sendActivityHeartbeat(payload: {
  session_id: string
  visible: boolean
  interacted: boolean
}) {
  return request<HeartbeatResult>("POST", "/api/v1/activity/heartbeat", payload)
}
