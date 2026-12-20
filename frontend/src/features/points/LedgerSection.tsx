import { useCallback, useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import { getPointsLedger, type PointsLedger, type PointsLedgerItem } from "@/lib/pointsCenter"
import { SOURCE_LABELS } from "./taskCopy"
import { cn } from "@/lib/utils"

function changeLabel(item: PointsLedgerItem) {
  if (item.change_type === "REFUND" || item.change_type === "RELEASE") return "返还"
  if (item.change_type === "EXPIRE") return "到期"
  if (item.change_type === "RECHARGE") return "充值"
  if (item.change_type === "GIFT") return "赠送"
  if (item.change_type === "EARN" || item.change_type === "ADJUST") return item.amount > 0 ? "收入" : "消费"
  if (item.change_type === "SPEND" || item.change_type === "SETTLE") return "消费"
  return SOURCE_LABELS[item.change_type] ?? "积分变动"
}

function formatTime(iso: string) {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return date.toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
}

/** 收支流水（游标分页，点「加载更多」向后追加）。 */
export function LedgerSection({ refreshKey }: { refreshKey?: number }) {
  const [items, setItems] = useState<PointsLedgerItem[]>([])
  const [cursor, setCursor] = useState<number | null | undefined>(undefined)
  const [hasMore, setHasMore] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")

  const fetchPage = useCallback(async (nextCursor?: number) => {
    setLoading(true)
    setError("")
    try {
      const page: PointsLedger = await getPointsLedger(nextCursor, 20)
      setItems((current) => (nextCursor === undefined ? page.items : [...current, ...page.items]))
      setCursor(page.next_cursor)
      setHasMore(Boolean(page.has_more && page.next_cursor != null))
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : "流水读取失败")
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void fetchPage(undefined)
  }, [fetchPage, refreshKey])

  return (
    <section aria-label="收支记录" className="space-y-2">
      <div>
        <h2 className="text-[16px] font-semibold text-ink">收支记录</h2>
        <p className="mt-0.5 text-[12.5px] text-ink-soft">最近 {items.length} 条，按时间倒序</p>
      </div>
      <div className="overflow-hidden rounded-[16px] border border-line-light bg-surface">
        {error && (
          <div className="flex flex-wrap items-center gap-2 px-4 py-3 text-[13px] text-danger">
            <span role="status">流水读取失败：{error}</span>
            <Button type="button" variant="outline" size="sm" onClick={() => void fetchPage(undefined)}>
              重试
            </Button>
          </div>
        )}
        {!error && items.length === 0 && (
          <p className="px-4 py-6 text-center text-[13px] text-ink-soft">{loading ? "正在读取流水…" : "暂无收支记录"}</p>
        )}
        {items.length > 0 && (
          <ul className="divide-y divide-line-light">
            {items.map((item) => (
              <li key={item.ledger_id} className="flex items-center justify-between gap-3 px-4 py-2.5">
                <div className="min-w-0">
                  <p className="truncate text-[13.5px] text-ink">{item.note || changeLabel(item)}</p>
                  <p className="mt-0.5 text-[12px] text-ink-soft">
                    {formatTime(item.created_at)} · {changeLabel(item)}
                  </p>
                </div>
                <div className="shrink-0 text-right">
                  <p className={cn("text-[13.5px] font-semibold tabular-nums", item.amount > 0 ? "text-success" : "text-ink")}>
                    {item.amount > 0 ? "+" : ""}
                    {item.amount.toLocaleString("zh-CN")}
                  </p>
                  <p className="mt-0.5 text-[12px] tabular-nums text-ink-soft">余额 {item.balance_after.toLocaleString("zh-CN")}</p>
                </div>
              </li>
            ))}
          </ul>
        )}
        {hasMore && (
          <div className="border-t border-line-light p-3 text-center">
            <Button type="button" variant="ghost" size="sm" disabled={loading} onClick={() => void fetchPage(cursor ?? undefined)}>
              {loading ? "加载中…" : "加载更多"}
            </Button>
          </div>
        )}
      </div>
    </section>
  )
}
