import { useCallback, useEffect, useState } from "react"
import { Clock } from "lucide-react"
import { Button } from "@/components/ui/button"
import { getPointsSources, type PointsSourceSummary } from "@/lib/pointsCenter"
import { SOURCE_LABELS } from "./taskCopy"

function formatDay(value: string | null): string {
  if (!value) return ""
  // 最早到期日由服务端按日聚合，已是 YYYY-MM-DD
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value.replaceAll("-", "/")
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, "0")
  const d = String(date.getDate()).padStart(2, "0")
  return `${y}/${m}/${d}`
}

function sourceLabel(sourceType: string): string {
  return SOURCE_LABELS[sourceType] ?? "其他积分"
}

/**
 * 积分有效期与临期提醒：展示最早到期日、当日到期总额，以及窗口内即将到期的批次。
 * 数据来自云端只读聚合 `GET /api/v1/points/sources` 的 `expiring`，前端不自行计算余额。
 */
export function ValiditySection({ refreshKey }: { refreshKey?: number }) {
  const [summary, setSummary] = useState<PointsSourceSummary | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")

  const load = useCallback(async () => {
    setLoading(true)
    setError("")
    try {
      setSummary(await getPointsSources())
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : "积分有效期读取失败")
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load, refreshKey])

  const expiring = summary?.expiring
  const items = expiring?.items ?? []
  const earliest = expiring?.earliest_expire_at ?? null
  const sameDayTotal = expiring?.same_day_total ?? 0

  return (
    <section aria-label="积分有效期" className="rounded-[20px] border border-line-light bg-surface p-4">
      <div className="flex items-start gap-3">
        <span
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-sea-subtle text-sea"
          aria-hidden="true"
        >
          <Clock className="h-5 w-5" strokeWidth={2} />
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="text-[15px] font-semibold text-ink">积分有效期</h2>
          <p className="mt-0.5 text-[12.5px] text-ink-soft">赠送、任务奖励等积分到期后会自动失效；充值积分不过期。</p>

          {error && (
            <div className="mt-2 flex flex-wrap items-center gap-2 text-[13px] text-danger">
              <span role="status">积分有效期读取失败：{error}</span>
              <Button type="button" variant="outline" size="sm" onClick={() => void load()}>
                重试
              </Button>
            </div>
          )}

          {!error && loading && !summary && (
            <p className="mt-2 text-[13px] text-ink-soft">正在读取积分有效期…</p>
          )}

          {!error && expiring && (
            <>
              {earliest ? (
                <p className="mt-2 text-[13px] font-medium text-warning">
                  最早 {formatDay(earliest)} 到期，当日共 {sameDayTotal.toLocaleString("zh-CN")} 积分
                </p>
              ) : (
                <p className="mt-2 text-[13px] text-ink-soft">
                  {expiring.has_no_expiry_batches
                    ? "当前没有即将到期的积分（充值积分长期有效）"
                    : "当前没有即将到期的积分"}
                </p>
              )}

              {items.length > 0 && (
                <p className="mt-2 text-[12px] text-ink-soft">近 {expiring.within_days ?? 30} 天内即将到期：</p>
              )}
              {items.length > 0 && (
                <ul aria-label="即将到期批次" className="mt-2 divide-y divide-line-light border-t border-line-light">
                  {items.map((item) => {
                    const frozen = item.frozen_amount ?? 0
                    const amount = item.remaining_amount + frozen
                    return (
                      <li key={item.batch_id} className="flex items-center justify-between gap-3 py-2">
                        <div className="min-w-0">
                          <p className="text-[13px] text-ink">
                            {sourceLabel(item.source_type)} · {formatDay(item.expire_at)} 到期
                          </p>
                          {frozen > 0 && (
                            <p className="mt-0.5 text-[12px] text-ink-soft">
                              其中 {frozen.toLocaleString("zh-CN")} 积分受冻结保护，暂不清扫
                            </p>
                          )}
                        </div>
                        <p className="shrink-0 text-[13px] font-semibold tabular-nums text-ink">
                          {amount.toLocaleString("zh-CN")} 积分
                        </p>
                      </li>
                    )
                  })}
                </ul>
              )}
            </>
          )}
        </div>
      </div>
    </section>
  )
}
