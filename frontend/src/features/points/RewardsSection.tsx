import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Link } from "react-router-dom"
import { Check, Gift, Loader2, RefreshCw } from "lucide-react"
import { Button } from "@/components/ui/button"
import { ApiError } from "@/lib/api"
import {
  claimAllPointsRewards,
  claimPointsReward,
  createPointsInviteLink,
  getPointsRewards,
  getRewardDetail,
  type InvitationReward,
  type RewardReceipt,
  type RewardsResponse,
  type RewardTask,
} from "@/lib/pointsCenter"
import { cn } from "@/lib/utils"
import { TASK_COPY } from "./taskCopy"

type ActionStatus = "claiming" | "checking" | "claimed" | "expired" | "failed" | "unknown"
interface RewardAction {
  title: string
  status: ActionStatus
  message?: string
}

function textOf(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "操作失败，请稍后再试"
}

function shownStatus(status: RewardTask["status"], action?: RewardAction) {
  return action?.status === "claimed" || action?.status === "expired" ? action.status : status
}

function verifyReceipt(receipt: RewardReceipt | undefined, rewardId: string): RewardReceipt {
  if (
    !receipt ||
    receipt.reward_id !== rewardId ||
    typeof receipt.ledger_txn_id !== "string" ||
    !receipt.ledger_txn_id ||
    !Number.isSafeInteger(receipt.granted_amount) ||
    receipt.granted_amount <= 0
  ) {
    throw new Error("领取回执无法确认")
  }
  return receipt
}

/** 做任务领积分：每日任务 / 一次性任务 / 邀请奖励，逐项领取 + 一键领取 + 核对回执。 */
export function RewardsSection({ onBalanceChanged }: { onBalanceChanged?: () => void }) {
  const [data, setData] = useState<RewardsResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")
  const [tick, setTick] = useState(0)
  const [cursors, setCursors] = useState<(string | null)[]>([null])
  const [actions, setActions] = useState<Record<string, RewardAction>>({})
  const [notice, setNotice] = useState("")
  const [claimingAll, setClaimingAll] = useState(false)
  const [inviteBusy, setInviteBusy] = useState(false)
  const [inviteError, setInviteError] = useState("")
  const [copied, setCopied] = useState(false)
  const inFlight = useRef(new Set<string>())
  const cursor = cursors[cursors.length - 1]

  const cursorRef = useRef(cursor)
  cursorRef.current = cursor

  const refresh = useCallback(() => setTick((value) => value + 1), [])

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError("")
    getPointsRewards(cursor)
      .then((next) => {
        if (cancelled) return
        setData(next)
      })
      .catch((err) => {
        if (!cancelled) setError(textOf(err))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [cursor, tick])

  const setAction = (rewardId: string, action: RewardAction) => {
    setActions((current) => ({ ...current, [rewardId]: action }))
  }

  /** 5xx/网络错误后向服务端核对结果，避免重复领取或漏记到账。 */
  const reconcileReward = useCallback(
    async (rewardId: string, title: string) => {
      setAction(rewardId, { title, status: "checking" })
      try {
        const detail = await getRewardDetail(rewardId)
        if (detail.status === "claimed" && detail.receipt) {
          setAction(rewardId, { title, status: "claimed" })
          setNotice(`${title}：+${detail.receipt.granted_amount} 积分已到账`)
          onBalanceChanged?.()
        } else if (detail.status === "expired") {
          setAction(rewardId, { title, status: "expired" })
        } else if (detail.status === "claimable") {
          setAction(rewardId, { title, status: "failed", message: "原奖励未到账，可以重新领取。" })
        } else {
          setAction(rewardId, { title, status: "unknown", message: "原奖励状态无法确认" })
        }
      } catch (err) {
        setAction(rewardId, { title, status: "unknown", message: `暂时无法确认到账：${textOf(err)}` })
      }
    },
    [onBalanceChanged],
  )

  const claimOne = async (rewardId: string, title: string) => {
    if (inFlight.current.has(rewardId)) return
    inFlight.current.add(rewardId)
    setNotice("")
    setAction(rewardId, { title, status: "claiming" })
    try {
      const receipt = await claimPointsReward(rewardId)
      const verified = verifyReceipt(receipt, rewardId)
      setAction(rewardId, { title, status: "claimed" })
      setNotice(`${title}：+${verified.granted_amount} 积分已到账`)
      onBalanceChanged?.()
      refresh()
    } catch (err) {
      if (err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 408) {
        if (err.code === "REWARD_EXPIRED") {
          setAction(rewardId, { title, status: "expired" })
          setNotice("这条每日奖励的领取期限已过，请查看今天的任务。")
          refresh()
        } else {
          setAction(rewardId, { title, status: "failed", message: textOf(err) })
        }
        return
      }
      await reconcileReward(rewardId, title)
    } finally {
      inFlight.current.delete(rewardId)
    }
  }

  const actionFor = (task: RewardTask) => (task.reward_id ? actions[task.reward_id] : undefined)
  const actionForInvite = (invite: InvitationReward) => actions[invite.reward_id]

  const claimableTasks = useMemo(
    () =>
      data
        ? data.tasks.filter(
            (task) => task.reward_id !== null && shownStatus(task.status, actionFor(task)) === "claimable",
          )
        : [],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [data, actions],
  )
  const claimableInvites = useMemo(
    () => (data ? data.invitations.filter((invite) => shownStatus(invite.status, actionForInvite(invite)) === "claimable") : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [data, actions],
  )
  const claimableCount = claimableTasks.length + claimableInvites.length
  const claimableAmount =
    claimableTasks.reduce((sum, task) => sum + task.amount, 0) +
    claimableInvites.reduce((sum, invite) => sum + invite.amount, 0)

  const claimAll = async () => {
    if (claimingAll || claimableCount === 0) return
    setClaimingAll(true)
    setNotice("")
    try {
      const result = await claimAllPointsRewards()
      if (result.claimed_count > 0) {
        setNotice(`已一键领取 ${result.claimed_count} 项，共 +${result.total_granted} 积分`) 
        onBalanceChanged?.()
      } else {
        setNotice("当前没有可领取的积分奖励。")
      }
      setActions((current) => {
        const next = { ...current }
        for (const receipt of result.receipts ?? []) next[receipt.reward_id] = { title: "积分奖励", status: "claimed" }
        return next
      })
      refresh()
    } catch (err) {
      setNotice(`一键领取失败：${textOf(err)}`)
    } finally {
      setClaimingAll(false)
    }
  }

  const generateInvite = async () => {
    if (inviteBusy) return
    setInviteBusy(true)
    setInviteError("")
    try {
      const result = await createPointsInviteLink()
      if (result?.invite_url) {
        setData((current) => (current ? { ...current, invite_url: result.invite_url } : current))
      } else {
        setInviteError("云端没有返回邀请链接")
      }
    } catch (err) {
      setInviteError(textOf(err))
    } finally {
      setInviteBusy(false)
    }
  }

  const copyInvite = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1600)
    } catch {
      setInviteError("复制失败，请手动选中链接复制")
    }
  }

  const dailyTasks = data ? data.tasks.filter((task) => task.period === "daily") : []
  const onceTasks = data ? data.tasks.filter((task) => task.period === "once") : []
  const nextCursor = data?.next_invite_cursor ?? null
  const inviteUrl = data?.invite_url || ""

  return (
    <section aria-label="做任务领积分" className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-[16px] font-semibold text-ink">做任务领积分</h2>
          <p className="mt-0.5 text-[12.5px] text-ink-soft">每日任务零点刷新；完成对应动作后回到这里领取</p>
        </div>
        <Button type="button" variant="ghost" size="sm" onClick={refresh} disabled={loading}>
          <RefreshCw className={cn("h-4 w-4", loading && "animate-spin")} strokeWidth={2} />
          刷新
        </Button>
      </div>

      {claimableCount >= 2 && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-[16px] border border-sea/30 bg-sea-subtle/50 px-4 py-3">
          <div className="text-[13.5px] text-ink">
            <span className="font-semibold">你有 {claimableCount} 项待领取积分</span>
            <span className="ml-2 font-semibold tabular-nums text-sea">共 +{claimableAmount.toLocaleString("zh-CN")} 积分</span>
          </div>
          <Button type="button" size="sm" disabled={claimingAll} onClick={() => void claimAll()}>
            {claimingAll ? "正在领取…" : `一键领取全部（+${claimableAmount.toLocaleString("zh-CN")}）`}
          </Button>
        </div>
      )}

      {notice && (
        <p role="status" className="rounded-lg bg-surface-subtle px-3 py-2 text-[13px] text-ink-soft">
          {notice}
        </p>
      )}

      {error && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-danger/25 bg-danger/5 px-3 py-2 text-[13px] text-danger">
          <span role="status">积分任务读取失败：{error}</span>
          <Button type="button" variant="outline" size="sm" onClick={refresh}>
            重新读取
          </Button>
        </div>
      )}

      {!data && loading && <p role="status" className="text-[13px] text-ink-soft">正在读取积分任务…</p>}

      {data && (
        <>
          {Object.entries(actions)
            .filter(([, state]) => state.status === "unknown")
            .map(([rewardId, state]) => (
              <div key={rewardId} className="flex flex-wrap items-center gap-2 text-[13px]">
                <span role="status" className="text-danger">
                  {state.title}：{state.message}
                </span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void reconcileReward(rewardId, state.title)}
                >
                  核对领取结果
                </Button>
              </div>
            ))}

          <div>
            <h3 className="text-[14px] font-semibold text-ink">每日任务</h3>
            <div className="mt-2 grid gap-3 md:grid-cols-2">
              {dailyTasks.map((task) => (
                <TaskCard
                  key={task.task_code}
                  task={task}
                  activeSeconds={data.active_seconds}
                  action={actionFor(task)}
                  onClaim={claimOne}
                  onReconcile={reconcileReward}
                />
              ))}
            </div>
          </div>

          {onceTasks.length > 0 && (
            <div>
              <h3 className="text-[14px] font-semibold text-ink">一次性任务</h3>
              <div className="mt-2 grid gap-3 md:grid-cols-2">
                {onceTasks.map((task) => (
                  <TaskCard
                    key={task.task_code}
                    task={task}
                    activeSeconds={data.active_seconds}
                    action={actionFor(task)}
                    onClaim={claimOne}
                    onReconcile={reconcileReward}
                  />
                ))}
              </div>
            </div>
          )}

          <div>
            <h3 className="text-[14px] font-semibold text-ink">邀请奖励</h3>
            <div className="mt-2 rounded-[16px] border border-line-light bg-surface p-4">
              {inviteUrl ? (
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    readOnly
                    value={inviteUrl}
                    aria-label="我的邀请链接"
                    onFocus={(event) => event.currentTarget.select()}
                    className="h-10 min-w-0 flex-1 rounded-md border border-line-light bg-surface-subtle px-3 text-[13px] text-ink-soft"
                  />
                  <Button type="button" variant="secondary" size="sm" onClick={() => void copyInvite(inviteUrl)}>
                    {copied ? "已复制" : "复制链接"}
                  </Button>
                </div>
              ) : (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-[13px] text-ink-soft">生成你的专属邀请链接，好友通过链接注册达标后你可领取奖励。</p>
                  <Button type="button" variant="secondary" size="sm" disabled={inviteBusy} onClick={() => void generateInvite()}>
                    {inviteBusy ? <Loader2 className="h-4 w-4 animate-spin" strokeWidth={2} /> : <Gift className="h-4 w-4" strokeWidth={2} />}
                    {inviteBusy ? "生成中…" : "生成邀请链接"}
                  </Button>
                </div>
              )}
              {inviteError && <p role="status" className="mt-2 text-[12.5px] text-danger">{inviteError}</p>}

              {data.invitations.length > 0 ? (
                <ul className="mt-3 divide-y divide-line-light border-t border-line-light">
                  {data.invitations.map((invite) => {
                    const action = actionForInvite(invite)
                    const shown = shownStatus(invite.status, action)
                    const date = new Date(invite.qualified_at)
                    const dateText = Number.isNaN(date.getTime())
                      ? invite.qualified_at
                      : date.toLocaleString("zh-CN", { month: "long", day: "numeric", hour: "2-digit", minute: "2-digit" })
                    return (
                      <li key={invite.reward_id} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                        <div>
                          <p className="text-[13.5px] font-semibold text-ink">+{invite.amount} 积分</p>
                          <p className="mt-0.5 text-[12px] text-ink-soft">{dateText} 达标</p>
                        </div>
                        <RewardButton
                          status={shown}
                          amount={invite.amount}
                          action={action}
                          actionLabel="领取"
                          onClaim={() => void claimOne(invite.reward_id, `${dateText} 的邀请奖励`)}
                          onCheck={() => void reconcileReward(invite.reward_id, `${dateText} 的邀请奖励`)}
                        />
                      </li>
                    )
                  })}
                </ul>
              ) : (
                <p className="mt-3 text-[13px] text-ink-soft">暂无邀请奖励。</p>
              )}

              {(cursors.length > 1 || nextCursor != null) && (
                <div className="mt-3 flex items-center gap-2">
                  <p className="mr-auto text-[12.5px] text-ink-soft">第 {cursors.length} 页</p>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={cursors.length <= 1 || loading}
                    onClick={() => setCursors((current) => current.slice(0, -1))}
                  >
                    上一页
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={nextCursor == null || loading || cursors.includes(nextCursor)}
                    onClick={() => {
                      if (nextCursor != null) setCursors((current) => [...current, nextCursor])
                    }}
                  >
                    下一页
                  </Button>
                </div>
              )}
            </div>
          </div>
        </>
      )}
    </section>
  )
}

interface RewardButtonProps {
  status: string
  amount: number
  action?: RewardAction
  actionLabel?: string
  onClaim: () => void
  onCheck: () => void
}

function RewardButton({ status, amount, action, actionLabel = "领取", onClaim, onCheck }: RewardButtonProps) {
  if (action?.status === "unknown") {
    return (
      <Button type="button" variant="outline" size="sm" onClick={onCheck}>
        核对结果
      </Button>
    )
  }
  if (action?.status === "claiming" || action?.status === "checking") {
    return (
      <Button type="button" variant="secondary" size="sm" disabled>
        <Loader2 className="h-4 w-4 animate-spin" strokeWidth={2} />
        {action.status === "checking" ? "核对中…" : "领取中…"}
      </Button>
    )
  }
  if (status === "claimable") {
    return (
      <Button type="button" size="sm" onClick={onClaim}>
        {actionLabel} +{amount}
      </Button>
    )
  }
  if (status === "claimed") {
    return (
      <span className="inline-flex items-center gap-1 text-[12.5px] font-medium text-success">
        <Check className="h-4 w-4" strokeWidth={2} />
        已领取
      </span>
    )
  }
  if (status === "expired") {
    return <span className="text-[12.5px] text-ink-disabled">已过期</span>
  }
  return <span className="text-[12.5px] text-ink-disabled">未达标</span>
}

function TaskCard({
  task,
  activeSeconds,
  action,
  onClaim,
  onReconcile,
}: {
  task: RewardTask
  activeSeconds: number
  action?: RewardAction
  onClaim: (rewardId: string, title: string) => Promise<void>
  onReconcile: (rewardId: string, title: string) => Promise<void>
}) {
  const copy = TASK_COPY[task.task_code]
  if (!copy) return null
  const shown = shownStatus(task.status, action)
  const minutes = copy.minutes
  const elapsed = minutes == null ? 0 : Math.min(minutes, Math.floor((activeSeconds || 0) / 60))
  return (
    <div className="flex flex-col justify-between gap-3 rounded-[16px] border border-line-light bg-surface p-4">
      <div>
        <div className="flex items-start justify-between gap-3">
          <h4 className="text-[14px] font-semibold text-ink">{copy.title}</h4>
          <span className="shrink-0 rounded-full bg-sea-subtle px-2 py-0.5 text-[12px] font-semibold tabular-nums text-sea">
            +{task.amount}
          </span>
        </div>
        <p className="mt-1 text-[12.5px] leading-relaxed text-ink-soft">{copy.description}</p>
        {minutes != null && (
          <p className="mt-1.5 text-[12.5px] font-medium tabular-nums text-ink-soft">
            {elapsed} / {minutes} 分钟
          </p>
        )}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        {shown === "pending" && copy.to ? (
          <Link
            to={copy.to}
            className="inline-flex min-h-[36px] items-center text-[13px] font-medium text-sea underline-offset-2 hover:underline"
          >
            去完成
          </Link>
        ) : (
          <span className="text-[12.5px] text-ink-disabled">{shown === "pending" ? "未达标" : ""}</span>
        )}
        <RewardButton
          status={shown}
          amount={task.amount}
          action={action}
          onClaim={() => {
            if (task.reward_id) void onClaim(task.reward_id, copy.title)
          }}
          onCheck={() => {
            if (task.reward_id) void onReconcile(task.reward_id, copy.title)
          }}
        />
      </div>
      {action?.status === "failed" && action.message && (
        <p role="status" className="text-[12px] text-danger">
          {action.message}
        </p>
      )}
    </div>
  )
}
