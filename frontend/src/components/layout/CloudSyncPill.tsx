import { useEffect, useState } from "react"
import { useNavigate } from "react-router-dom"
import {
  ChevronsUpDown,
  Coins,
  HardDrive,
  Loader2,
  LogOut,
  Monitor,
  Moon,
  RefreshCw,
  Settings,
  Sun,
} from "lucide-react"
import { useTheme } from "next-themes"
import { useAuth } from "@/context/AuthContext"
import { authApi } from "@/lib/api"
import { useSyncStatus, type CloudSyncVisualState } from "@/context/SyncStatusContext"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { StorageDialog } from "./StorageDialog"
import { normalizePointsDisplay, type PointsSnapshot } from "@/lib/pointsDisplay"
import { cn } from "@/lib/utils"

const DOT_CLASS: Record<CloudSyncVisualState, string> = {
  synced: "bg-sea-bright",
  pending: "bg-warning",
  error: "bg-danger",
  offline: "bg-ink-disabled",
}

const STATE_LABEL: Record<CloudSyncVisualState, string> = {
  synced: "已同步",
  pending: "待同步",
  error: "同步异常",
  offline: "离线模式",
}

const THEME_OPTIONS = [
  { id: "light", label: "浅色模式", Icon: Sun },
  { id: "dark", label: "深色模式", Icon: Moon },
  { id: "system", label: "跟随系统", Icon: Monitor },
] as const

const MENU_ROW_CLASS =
  "flex h-[34px] w-full items-center gap-2 rounded-[6px] px-2.5 text-[13px] text-ink transition-[background-color,color,transform] [transition-duration:var(--dur-micro)] ease-out-snappy can-hover:hover:bg-hover-soft active:scale-[0.985] motion-reduce:active:scale-100 outline-none focus-visible:ring-2 focus-visible:ring-sea/35"

/**
 * 侧栏底部单一整行账号与同步菜单（对齐 Codex / Claude 桌面端）：
 * - 展开态弹窗精确对齐侧栏内部宽度（234px）；折叠态从右侧弹出
 * - 统一收口外观切换、同步状态/快捷同步、积分余额、设置（全站侧栏唯一入口）与退出登录
 * - 云存储进度条常态收口到设置页，仅占用 ≥80% 时在弹层轻预警
 */
export function CloudSyncPill({
  collapsed = false,
  onNavigate,
}: {
  collapsed?: boolean
  onNavigate?: () => void
}) {
  const navigate = useNavigate()
  const { theme, setTheme } = useTheme()
  const { user, logout, nicknameReady } = useAuth()
  const { zhixu, syncStatus, syncing, lastError, failure, state, lastSyncLabel, retrySync } =
    useSyncStatus()
  const [open, setOpen] = useState(false)
  const [storageOpen, setStorageOpen] = useState(false)
  const [points, setPoints] = useState<PointsSnapshot | null>(null)
  const [pointsError, setPointsError] = useState("")
  const [storage, setStorage] = useState<{
    used_bytes: number
    limit_bytes: number
    plan_name?: string | null
  } | null>(null)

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
  const pillText = unsupported
    ? "仅本机可用"
    : state === "pending" && pending > 0
      ? `待同步 ${pending} 条`
      : STATE_LABEL[state]
  const displayName = nicknameReady ? user?.nickname || "学习者" : user?.email || "账号"
  const emailSubtitle = zhixu?.logged_in ? zhixu.email || "云端账号已连接" : "未登录云端账号"
  const showSubtitle = emailSubtitle !== displayName
  const avatarChar = (nicknameReady ? user?.nickname || user?.email || "?" : user?.email || "?").charAt(0)
  const storageRatio =
    storage && storage.limit_bytes > 0 ? storage.used_bytes / storage.limit_bytes : 0
  const showStorageWarning = storageRatio >= 0.8
  const syncEmphasized = !syncing && (pending > 0 || Boolean(lastError))
  const currentTheme = theme || "system"

  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            aria-label={`云同步状态：${pillText}`}
            title={`${displayName} · ${pillText}`}
            className={cn(
              "group flex min-h-11 items-center rounded-[10px] text-left transition-[background-color,transform] [transition-duration:var(--dur-micro)] ease-out-snappy focus-ring can-hover:hover:bg-hover-soft active:scale-[0.985] motion-reduce:active:scale-100",
              collapsed
                ? "w-10 justify-center px-0 py-1.5"
                : "w-full min-w-0 gap-2.5 px-2 py-1.5",
            )}
          >
            <div className="relative flex size-8 shrink-0 items-center justify-center rounded-full bg-sea-subtle text-[13px] font-semibold text-sea">
              {avatarChar}
              <span
                data-sync-dot={collapsed ? state : undefined}
                className={cn(
                  "absolute -right-0.5 -bottom-0.5 h-2.5 w-2.5 rounded-full ring-2 ring-shell",
                  DOT_CLASS[state],
                  collapsed ? "block" : "hidden",
                  syncing && "animate-pulse",
                )}
              />
            </div>

            {!collapsed && (
              <>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13.5px] font-medium leading-tight text-ink">
                    {displayName}
                  </div>
                  <div className="mt-0.5 inline-flex max-w-full items-center gap-1.5 text-[11.5px] leading-tight text-ink-disabled">
                    <span
                      data-sync-dot={!collapsed ? state : undefined}
                      className={cn(
                        "h-1.5 w-1.5 shrink-0 rounded-full",
                        DOT_CLASS[state],
                        syncing && "animate-pulse",
                      )}
                    />
                    <span className="truncate">{syncing ? "同步中…" : pillText}</span>
                  </div>
                </div>
                <ChevronsUpDown
                  className="h-3.5 w-3.5 shrink-0 text-ink-disabled transition-colors group-hover:text-ink-soft"
                  strokeWidth={1.8}
                  aria-hidden="true"
                />
              </>
            )}
          </button>
        </PopoverTrigger>

        <PopoverContent
          side={collapsed ? "right" : "top"}
          align={collapsed ? "end" : "start"}
          sideOffset={collapsed ? 12 : 8}
          className={cn(
            "rounded-lg border border-line bg-surface-elevated p-1.5 shadow-float",
            collapsed ? "w-[234px]" : "w-[var(--radix-popover-trigger-width)] min-w-[234px] max-w-[234px]",
          )}
        >
          {/* 1. 账号头 */}
          <div className="px-2.5 py-2">
            <div className="flex items-center justify-between gap-2">
              <span className="truncate text-[13.5px] font-semibold leading-tight text-ink">
                {displayName}
              </span>
              <span className="inline-flex shrink-0 items-center gap-1.5 text-[11px] font-medium text-ink-soft">
                <span className={cn("h-1.5 w-1.5 rounded-full", DOT_CLASS[state])} />
                {STATE_LABEL[state]}
              </span>
            </div>
            {showSubtitle && (
              <div className="mt-0.5 truncate text-[11.5px] text-ink-disabled">
                {emailSubtitle}
              </div>
            )}
          </div>

          <div className="my-1 border-t border-line-light" />

          {/* 2. 同步状态与轻操作 + 极简积分行（无嵌套灰底盒） */}
          <div className="px-2.5 py-1.5">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="truncate text-[12px] text-ink-soft">
                  {syncStatus && pending > 0 ? `待上传 ${pending} 条` : "云端同步"}
                </div>
                <div className="mt-0.5 truncate text-[11px] tabular-nums text-ink-disabled">
                  {lastSyncLabel || "尚未同步"}
                </div>
              </div>
              <button
                type="button"
                disabled={syncing || !zhixu?.logged_in}
                onClick={() => void retrySync()}
                className={cn(
                  "inline-flex h-7 shrink-0 items-center gap-1 rounded-[6px] px-2 text-[12px] font-medium transition-[background-color,color,transform] [transition-duration:var(--dur-micro)] ease-out-snappy active:scale-[0.97] motion-reduce:active:scale-100 disabled:pointer-events-none disabled:opacity-45 outline-none focus-visible:ring-2 focus-visible:ring-sea/35",
                  syncEmphasized
                    ? "bg-sea-subtle text-sea can-hover:hover:bg-sea/15"
                    : "text-ink-soft can-hover:hover:bg-hover-soft can-hover:hover:text-ink",
                )}
              >
                {syncing ? (
                  <Loader2 className="h-3 w-3 animate-spin" strokeWidth={2} />
                ) : (
                  <RefreshCw className="h-3 w-3" strokeWidth={1.9} />
                )}
                {syncing ? "同步中…" : lastError ? "重试同步" : "立即同步"}
              </button>
            </div>

            {lastError && (
              <div className="mt-2 space-y-0.5 rounded-[6px] bg-danger-soft/75 px-2 py-1.5 text-[11px] leading-relaxed text-danger">
                <p className="font-medium">{lastError}</p>
                <p className="text-danger/85">
                  {unsupported
                    ? `本机已积累 ${pending} 条变更，云端补齐接口前不会上传；本地功能一切照常。`
                    : "本地数据不受影响，恢复后会继续同步。"}
                </p>
              </div>
            )}
          </div>

          {zhixu?.logged_in && (
            <button
              type="button"
              onClick={() => {
                setOpen(false)
                onNavigate?.()
                navigate("/settings#sync")
              }}
              className="flex min-h-8 w-full flex-col justify-center rounded-[6px] px-2.5 py-1 text-left text-[12.5px] text-ink-soft transition-colors can-hover:hover:bg-hover-soft can-hover:hover:text-ink outline-none focus-visible:ring-2 focus-visible:ring-sea/35"
            >
              <span className="flex w-full items-center justify-between gap-2">
                <span className="inline-flex items-center gap-2">
                  <Coins className="h-3.5 w-3.5 text-ink-disabled" strokeWidth={1.8} />
                  积分余额
                </span>
                <span className="tabular-nums font-medium text-ink">
                  {(() => {
                    if (!points) return pointsError ? "不可用" : "—"
                    const normalized = normalizePointsDisplay(points)
                    return normalized.total !== null ? normalized.total.toLocaleString("zh-CN") : "—"
                  })()}
                </span>
              </span>
              {(() => {
                if (!points) return null
                const normalized = normalizePointsDisplay(points)
                if (normalized.frozen !== null) {
                  return (
                    <span className="self-end break-all text-right text-[11px] leading-normal tabular-nums text-ink-disabled">
                      可用 {normalized.available !== null ? normalized.available.toLocaleString("zh-CN") : "—"} · 冻结 {normalized.frozen.toLocaleString("zh-CN")}
                    </span>
                  )
                }
                if (normalized.total === null && normalized.available !== null) {
                  return (
                    <span className="self-end break-all text-right text-[11px] leading-normal tabular-nums text-ink-disabled">
                      可用 {normalized.available.toLocaleString("zh-CN")}
                    </span>
                  )
                }
                return null
              })()}
            </button>
          )}

          {showStorageWarning && (
            <button
              type="button"
              onClick={() => {
                setOpen(false)
                setStorageOpen(true)
              }}
              className="flex h-[32px] w-full items-center justify-between gap-2 rounded-[6px] px-2.5 text-[12.5px] text-warning transition-colors can-hover:hover:bg-warning-soft/70 outline-none focus-visible:ring-2 focus-visible:ring-sea/35"
            >
              <span className="inline-flex items-center gap-2">
                <HardDrive className="h-3.5 w-3.5" strokeWidth={1.8} />
                存储空间将满
              </span>
              <span className="tabular-nums font-medium">{Math.round(storageRatio * 100)}%</span>
            </button>
          )}

          <div className="my-1 border-t border-line-light" />

          {/* 3. 外观三态 + 全站侧栏唯一设置入口 */}
          <div className="flex h-[34px] items-center justify-between gap-2 px-2.5">
            <span className="text-[12.5px] text-ink-soft">外观</span>
            <div
              role="group"
              aria-label="外观模式"
              className="inline-flex items-center gap-0.5 rounded-[7px] bg-paper-2 p-0.5"
            >
              {THEME_OPTIONS.map(({ id, label, Icon }) => {
                const active = currentTheme === id
                return (
                  <button
                    key={id}
                    type="button"
                    aria-label={label}
                    title={label}
                    aria-pressed={active}
                    onClick={() => setTheme(id)}
                    className={cn(
                      "flex h-6 w-7 items-center justify-center rounded-[5px] transition-[background-color,color] [transition-duration:var(--dur-micro)] outline-none focus-visible:ring-2 focus-visible:ring-sea/35",
                      active
                        ? "bg-surface text-ink shadow-xs"
                        : "text-ink-disabled can-hover:hover:text-ink",
                    )}
                  >
                    <Icon className="h-3.5 w-3.5" strokeWidth={1.8} />
                  </button>
                )
              })}
            </div>
          </div>

          <button
            type="button"
            onClick={() => {
              setOpen(false)
              onNavigate?.()
              navigate("/settings")
            }}
            className={MENU_ROW_CLASS}
          >
            <Settings className="h-3.5 w-3.5 text-ink-soft" strokeWidth={1.8} />
            设置
          </button>

          <div className="my-1 border-t border-line-light" />

          {/* 4. 退出登录 / 去登录 */}
          <button
            type="button"
            onClick={() => {
              setOpen(false)
              onNavigate?.()
              void logout().finally(() => navigate("/login"))
            }}
            className={cn(
              MENU_ROW_CLASS,
              "text-ink-soft can-hover:hover:bg-danger-soft/70 can-hover:hover:text-danger",
            )}
          >
            <LogOut className="h-3.5 w-3.5" strokeWidth={1.8} />
            退出登录
          </button>
        </PopoverContent>
      </Popover>

      <StorageDialog open={storageOpen} onOpenChange={setStorageOpen} />
    </>
  )
}
