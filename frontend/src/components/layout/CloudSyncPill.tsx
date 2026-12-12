import { useEffect, useState } from "react"
import { useNavigate } from "react-router-dom"
import { Cloud, CloudOff, Coins, HardDrive, Loader2, LogOut, RefreshCw, Settings } from "lucide-react"
import { useAuth } from "@/context/AuthContext"
import { authApi } from "@/lib/api"
import { useSyncStatus, type CloudSyncVisualState } from "@/context/SyncStatusContext"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { StorageDialog } from "./StorageDialog"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"

const DOT_CLASS: Record<CloudSyncVisualState, string> = {
  synced: "bg-sea-bright",
  pending: "bg-warning",
  error: "bg-danger",
  offline: "bg-ink-disabled",
}

function formatStorage(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B"
  const gb = bytes / 1024 ** 3
  if (gb >= 1) return `${gb.toFixed(1)} GB`
  const mb = bytes / 1024 ** 2
  if (mb >= 1) return `${Math.round(mb)} MB`
  return `${Math.round(bytes / 1024)} KB`
}

const STATE_LABEL: Record<CloudSyncVisualState, string> = {
  synced: "已同步",
  pending: "待同步",
  error: "同步异常",
  offline: "离线模式",
}

/**
 * 侧栏底部 / 手机抽屉的极简云同步状态微胶囊：
 * - 绿点（已同步）/ 琥珀点（待同步 N 条）/ 红点（同步异常）/ 灰点（未登录离线）
 * - 点击展开 Popover 查看账号、上次同步时间与「立即同步」
 */
export function CloudSyncPill({
  collapsed = false,
  onNavigate,
}: {
  collapsed?: boolean
  onNavigate?: () => void
}) {
  const navigate = useNavigate()
  const { user, logout, nicknameReady } = useAuth()
  const { zhixu, syncStatus, syncing, lastError, failure, state, lastSyncLabel, retrySync } =
    useSyncStatus()
  const [open, setOpen] = useState(false)
  const [storageOpen, setStorageOpen] = useState(false)
  const [points, setPoints] = useState<{ balance: number; available: number; frozen_amount: number; display_balance: number; currency: string; recent_7d_daily_avg_spend?: number } | null>(null)
  const [pointsError, setPointsError] = useState("")
  const [storage, setStorage] = useState<{ used_bytes: number; limit_bytes: number; plan_name?: string | null } | null>(null)

  useEffect(() => {
    if (!open || !zhixu?.logged_in) return
    let cancelled = false
    setPointsError("")
    void authApi
      .points()
      .then((data) => {
        if (!cancelled) setPoints(data)
      })
      .catch((err: unknown) => {
        if (!cancelled) setPointsError(err instanceof Error ? err.message : "积分信息不可用")
      })
    void authApi
      .storage()
      .then((data) => {
        if (!cancelled) setStorage(data)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [open, zhixu?.logged_in])

  const pending = syncStatus?.pending ?? 0
  /** 云端没有同步接口 ≠ 同步失败：它不会自愈，说清楚「只在本机」比一个红点有用 */
  const unsupported = failure?.kind === "unsupported"
  const pillText =
    unsupported
      ? "仅本机可用"
      : state === "pending" && pending > 0
        ? `待同步 ${pending} 条`
        : STATE_LABEL[state]

  return (
    <>
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={`云同步状态：${pillText}`}
          title={`${nicknameReady ? user?.nickname || "学习者" : user?.email || "账号"} · ${pillText}`}
          className={cn(
            "group flex min-h-11 min-w-11 items-center gap-3 rounded-xl text-left transition-fine focus-ring min-w-0",
            collapsed ? "md:w-11 md:justify-center md:px-0 flex-1 px-2 py-1.5" : "flex-1 px-2 py-1.5",
          )}
        >
          <div className="relative flex size-9 shrink-0 items-center justify-center rounded-full border-2 border-surface bg-primary-soft text-small font-bold text-primary">
            {(nicknameReady ? user?.nickname || user?.email || "?" : user?.email || "?").charAt(0)}
            <span
              data-sync-dot={collapsed ? state : undefined}
              className={cn(
                "absolute -right-0.5 -bottom-0.5 h-2.5 w-2.5 rounded-full ring-2 ring-sidebar",
                DOT_CLASS[state],
                collapsed ? "hidden md:block" : "hidden",
                syncing && "animate-pulse",
              )}
            />
          </div>
          <div className={cn("min-w-0 flex-1", collapsed && "md:hidden")}>
            <div className="text-small font-bold text-ink leading-tight truncate-1">
              {nicknameReady ? user?.nickname || "学习者" : user?.email || "账号"}
            </div>
            <div className="inline-flex items-center gap-1.5 text-micro text-ink-disabled leading-tight mt-0.5">
              <span
                data-sync-dot={!collapsed ? state : undefined}
                className={cn(
                  "w-1.5 h-1.5 rounded-full shrink-0",
                  DOT_CLASS[state],
                  syncing && "animate-pulse",
                )}
              />
              <span className="truncate">{syncing ? "同步中…" : pillText}</span>
            </div>
          </div>
        </button>
      </PopoverTrigger>

      <PopoverContent
        side="top"
        align="start"
        sideOffset={8}
        className="w-64 p-4 rounded-2xl border border-line-light bg-popover shadow-md space-y-3"
      >
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex items-center gap-2">
            <span className="w-7 h-7 rounded-md bg-sea-subtle text-sea flex items-center justify-center shrink-0">
              {zhixu?.logged_in ? (
                <Cloud className="w-4 h-4" strokeWidth={2} />
              ) : (
                <CloudOff className="w-4 h-4 text-ink-disabled" strokeWidth={2} />
              )}
            </span>
            <div className="min-w-0">
              <div className="text-small font-semibold text-ink leading-tight">云端同步</div>
              <div className="text-[11px] text-ink-soft truncate mt-0.5">
                {zhixu?.logged_in ? zhixu.email || "云端账号已连接" : "未登录云端账号"}
              </div>
            </div>
          </div>
          <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-ink-soft shrink-0">
            <span className={cn("w-2 h-2 rounded-full", DOT_CLASS[state])} />
            {STATE_LABEL[state]}
          </span>
        </div>

        <div className="rounded-sm bg-paper-2/75 border border-line-light px-3 py-2 space-y-1 text-caption">
          <div className="flex items-center justify-between gap-2">
            <span className="text-ink-soft">上次同步</span>
            <span className="text-ink tabular-nums">{lastSyncLabel || "尚未同步"}</span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-ink-soft">待上传</span>
            <span className="text-ink tabular-nums">{syncStatus ? `${pending} 条` : "—"}</span>
          </div>
          <div className="flex items-center justify-between gap-2 border-t border-line-light pt-1">
            <span className="inline-flex items-center gap-1 text-ink-soft">
              <Coins className="h-3 w-3" />
              积分余额
            </span>
            <span className="text-ink tabular-nums">
              {points ? Math.round(points.display_balance ?? points.available ?? points.balance) : "—"}
            </span>
          </div>
          {points?.recent_7d_daily_avg_spend != null ? (
            <div className="flex items-center justify-between gap-2 text-[11px] text-ink-tertiary">
              <span>近 7 天日均消耗</span>
              <span className="tabular-nums">{Math.round(points.recent_7d_daily_avg_spend)}</span>
            </div>
          ) : null}
          {pointsError ? <div className="text-[11px] text-danger">{pointsError}</div> : null}
          <div className="border-t border-line-light pt-1">
            <button
              type="button"
              className="flex w-full items-center justify-between gap-2 text-left hover:text-sea"
              onClick={() => {
                setOpen(false)
                setStorageOpen(true)
              }}
              title="管理云存储"
            >
              <span className="inline-flex items-center gap-1 text-ink-soft">
                <HardDrive className="h-3 w-3" />
                存储空间
              </span>
              <span className="text-ink tabular-nums">
                {storage ? `${formatStorage(storage.used_bytes)} / ${formatStorage(storage.limit_bytes)}` : "—"}
              </span>
            </button>
            {storage ? (
              <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-line-light">
                <div
                  className="h-full rounded-full bg-sea"
                  style={{ width: `${Math.min(100, (storage.used_bytes / Math.max(1, storage.limit_bytes)) * 100)}%` }}
                />
              </div>
            ) : null}
          </div>
        </div>

        {lastError && (
          <div className="text-[11px] leading-relaxed text-danger bg-danger-soft/75 border border-danger/25 rounded-xs px-2.5 py-1.5 space-y-1">
            <p className="font-medium">{lastError}</p>
            <p className="text-danger/80">
              {unsupported
                ? `本机已积累 ${pending} 条变更，云端补齐接口前不会上传；本地功能一切照常。`
                : "本地数据不受影响，恢复后会继续同步。"}
            </p>
          </div>
        )}

        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="primary"
            size="sm"
            className="flex-1"
            disabled={syncing || !zhixu?.logged_in}
            onClick={() => void retrySync()}
          >
            {syncing ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" strokeWidth={2} />
            ) : (
              <RefreshCw className="w-3.5 h-3.5" strokeWidth={2} />
            )}
            {syncing ? "同步中…" : lastError ? "重试同步" : "立即同步"}
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            aria-label="前往同步设置"
            title="前往同步设置"
            onClick={() => {
              setOpen(false)
              onNavigate?.()
              navigate("/settings#sync")
            }}
          >
            <Settings className="w-3.5 h-3.5" strokeWidth={2} />
          </Button>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="w-full justify-start text-ink-soft hover:text-danger"
          onClick={() => {
            setOpen(false)
            onNavigate?.()
            void logout().finally(() => navigate("/login"))
          }}
        >
          <LogOut className="w-3.5 h-3.5" strokeWidth={2} />
          退出登录
        </Button>
      </PopoverContent>
    </Popover>
    <StorageDialog open={storageOpen} onOpenChange={setStorageOpen} />
    </>
  )
}
