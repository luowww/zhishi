import { useCallback, useEffect, useState } from "react"
import { CalendarCheck, Loader2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { ApiError } from "@/lib/api"
import { claimCheckin, getCheckinStatus, type CheckinResponse } from "@/lib/pointsCenter"
import { cn } from "@/lib/utils"

function statusHeadline(data: CheckinResponse | null): string {
  if (!data) return "正在读取签到状态…"
  if (data.status === "disabled") return "每日签到暂未开启"
  if (data.status === "capped") return "今日赠送积分已达封顶"
  if (data.checked_in_today) {
    return `今日已签到，+${data.granted_amount} 积分到账`
  }
  if (data.status === "partial") return `今日可领 ${data.next_grant_amount ?? data.planned_amount} 积分（部分封顶）`
  return `今日可领 ${data.next_grant_amount ?? data.planned_amount} 积分`
}

function claimErrorText(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === "CHECKIN_DISABLED") return "每日签到暂未开启"
    if (error.code === "CHECKIN_CONFLICT") return "今日已有一条签到记录，请刷新后再看"
    if (error.status === 401) return "请先登录云端账号"
  }
  return error instanceof Error && error.message ? error.message : "签到失败，请稍后再试"
}

/** 每日签到卡片：只读 GET 进入，发放必须由用户显式点击（与 Web 端同一契约）。 */
export function CheckinSection({ onBalanceChanged }: { onBalanceChanged?: () => void }) {
  const [data, setData] = useState<CheckinResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")
  const [claiming, setClaiming] = useState(false)
  const [notice, setNotice] = useState("")

  const load = useCallback(async () => {
    setLoading(true)
    setError("")
    try {
      setData(await getCheckinStatus())
    } catch (err) {
      setError(claimErrorText(err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const claim = async () => {
    if (claiming || !data) return
    setClaiming(true)
    setError("")
    setNotice("")
    try {
      const result = await claimCheckin()
      setData(result)
      if (result.granted_amount > 0) setNotice(`签到成功，+${result.granted_amount} 积分已到账`)
      onBalanceChanged?.()
    } catch (err) {
      setError(claimErrorText(err))
      // 失败后以服务端状态为准（可能已在别处签到）
      void load()
    } finally {
      setClaiming(false)
    }
  }

  const disabled = !data || data.status === "disabled" || data.checked_in_today || data.status === "capped"
  const statusText = loading && !data ? "加载中…" : statusHeadline(data)

  return (
    <section aria-label="每日签到" className="rounded-[20px] border border-line-light bg-surface p-4">
      <div className="flex flex-wrap items-center gap-3">
        <span
          className={cn(
            "flex h-10 w-10 shrink-0 items-center justify-center rounded-xl",
            data?.checked_in_today ? "bg-success-soft text-success" : "bg-sea-subtle text-sea",
          )}
          aria-hidden="true"
        >
          <CalendarCheck className="h-5 w-5" strokeWidth={2} />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-[15px] font-semibold text-ink">每日签到</p>
          <p className="mt-0.5 text-[13px] text-ink-soft">{statusText}</p>
        </div>
        <Button
          type="button"
          variant={data?.checked_in_today ? "secondary" : "primary"}
          size="sm"
          disabled={disabled || claiming || loading}
          onClick={() => void claim()}
        >
          {claiming ? <Loader2 className="h-4 w-4 animate-spin" strokeWidth={2} /> : null}
          {claiming ? "领取中…" : data?.checked_in_today ? "今日已签到" : "签到领取"}
        </Button>
      </div>
      {notice && (
        <p role="status" className="mt-2 text-[13px] text-success">
          {notice}
        </p>
      )}
      {error && (
        <p role="status" className="mt-2 text-[13px] text-danger">
          {error}
        </p>
      )}
    </section>
  )
}
