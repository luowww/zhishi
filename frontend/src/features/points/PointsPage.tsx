import { useCallback, useEffect, useState } from "react"
import { Link } from "react-router-dom"
import { Coins } from "lucide-react"
import { AppShell } from "@/components/layout/AppShell"
import { PageHeader } from "@/components/blocks/PageHeader"
import { Button } from "@/components/ui/button"
import { ApiError } from "@/lib/api"
import { getPointsAccount, type PointsAccount } from "@/lib/pointsCenter"
import { CheckinSection } from "./CheckinSection"
import { RewardsSection } from "./RewardsSection"
import { RechargeSection } from "./RechargeSection"
import { LedgerSection } from "./LedgerSection"
import { ValiditySection } from "./ValiditySection"

function errorText(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "积分信息读取失败"
}

function WalletCard({
  account,
  loading,
  error,
  onRetry,
}: {
  account: PointsAccount | null
  loading: boolean
  error: string
  onRetry: () => void
}) {
  return (
    <section aria-label="可用积分" className="rounded-[20px] border border-line-light bg-surface p-5">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="text-[13px] text-ink-soft">可用积分</p>
          <p className="mt-1 text-[38px] font-semibold leading-none tabular-nums tracking-tight text-ink">
            {account ? account.available.toLocaleString("zh-CN") : loading ? "—" : "—"}
          </p>
          {account && account.frozen_amount > 0 && (
            <p className="mt-2 text-[12.5px] text-ink-soft">
              另有 {account.frozen_amount.toLocaleString("zh-CN")} 积分暂时冻结{account.display_balance != null ? `，总展示 ${account.display_balance.toLocaleString("zh-CN")}` : ""}
            </p>
          )}
          {account && (account.expired_to_sweep ?? 0) > 0 && (
            <p className="mt-2 text-[12.5px] text-warning">
              {account.expired_to_sweep!.toLocaleString("zh-CN")} 积分已到期，将于下次清扫时失效（不计入可用积分）
            </p>
          )}
          {account && (account.frozen_protected ?? 0) > 0 && (
            <p className="mt-2 text-[12.5px] text-ink-soft">
              另有 {account.frozen_protected!.toLocaleString("zh-CN")} 积分已到期，但因任务冻结仍受保护
            </p>
          )}
        </div>
        <div className="flex items-center gap-2 text-[12.5px] text-ink-soft">
          <Coins className="h-4 w-4 text-sea" strokeWidth={2} />
          {account?.as_of ? `更新于 ${account.as_of.replace("T", " ").slice(0, 16)}` : ""}
        </div>
      </div>
      {error && (
        <div className="mt-3 flex flex-wrap items-center gap-2 text-[13px] text-danger">
          <span role="status">{error}</span>
          <Button type="button" variant="outline" size="sm" onClick={onRetry}>
            重试
          </Button>
        </div>
      )}
    </section>
  )
}

export function PointsPage() {
  const [account, setAccount] = useState<PointsAccount | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")
  const [cloudLoginRequired, setCloudLoginRequired] = useState(false)
  const [revision, setRevision] = useState(0)

  const loadBalance = useCallback(async () => {
    try {
      const data = await getPointsAccount()
      setAccount(data)
      setError("")
      setCloudLoginRequired(false)
    } catch (err) {
      if (
        err instanceof ApiError &&
        (err.status === 401 || err.code === "CLOUD_NOT_LOGGED_IN" || err.code === "CLOUD_UNAUTHORIZED")
      ) {
        setCloudLoginRequired(true)
      } else {
        setError(errorText(err))
      }
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadBalance()
  }, [loadBalance])

  const onBalanceChanged = useCallback(() => {
    void loadBalance()
    setRevision((value) => value + 1)
  }, [loadBalance])

  return (
    <AppShell maxWidth={920}>
      <PageHeader title="积分中心" subtitle="每日签到、做任务领积分、充值">
        <Button type="button" variant="outline" size="sm" onClick={() => void loadBalance()}>
          刷新余额
        </Button>
      </PageHeader>

      {cloudLoginRequired ? (
        <div className="rounded-[20px] border border-line-light bg-surface p-6 text-[13.5px] text-ink-soft">
          <p className="font-medium text-ink">请先登录云端账号</p>
          <p className="mt-1 leading-relaxed">
            积分、签到、任务奖励与充值都保存在云端账号下。请先到
            <Link to="/settings#sync" className="mx-1 text-sea underline underline-offset-2">
              设置 · 云端同步
            </Link>
            登录。
          </p>
        </div>
      ) : (
        <>
          <WalletCard account={account} loading={loading} error={error} onRetry={() => void loadBalance()} />
          <div className="mt-5 space-y-6 pb-16">
            <ValiditySection refreshKey={revision} />
            <CheckinSection onBalanceChanged={onBalanceChanged} />
            <RewardsSection onBalanceChanged={onBalanceChanged} />
            <RechargeSection onBalanceChanged={onBalanceChanged} />
            <LedgerSection refreshKey={revision} />
          </div>
        </>
      )}
    </AppShell>
  )
}
