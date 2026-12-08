import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react"
import { useNavigate } from "react-router-dom"
import { toast } from "sonner"
import { useAuth } from "@/context/AuthContext"
import { authApi, type ZhixuStatus, type ZhixuSyncStatus } from "@/lib/api"
import { humanizeError } from "@/lib/errors"
import { PAGE_SYNC_EVENT } from "@/hooks/usePageSync"

export type CloudSyncVisualState = "synced" | "pending" | "error" | "offline"

export interface SyncStatusValue {
  zhixu: ZhixuStatus | null
  syncStatus: ZhixuSyncStatus | null
  syncing: boolean
  lastError: string | null
  state: CloudSyncVisualState
  lastSyncLabel: string
  refresh: () => Promise<void>
  triggerSync: () => Promise<void>
  reportSyncError: (msg: string | null) => void
}

export function formatSyncTimestamp(value?: string | null): string {
  if (!value) return ""
  const m = value.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/)
  return m ? `${m[1]} ${m[2]}` : value
}

export function getLatestSyncLabel(status: ZhixuSyncStatus | null): string {
  if (!status) return ""
  const a = status.last_push_at || ""
  const b = status.last_pull_at || ""
  const latest = a >= b ? a : b
  return formatSyncTimestamp(latest)
}

const defaultValue: SyncStatusValue = {
  zhixu: null,
  syncStatus: null,
  syncing: false,
  lastError: null,
  state: "offline",
  lastSyncLabel: "",
  refresh: async () => {},
  triggerSync: async () => {},
  reportSyncError: () => {},
}

const SyncStatusContext = createContext<SyncStatusValue>(defaultValue)

export function SyncStatusProvider({ children }: { children: ReactNode }) {
  const { authPhase, logout } = useAuth()
  const navigate = useNavigate()
  const [zhixu, setZhixu] = useState<ZhixuStatus | null>(null)
  const [syncStatus, setSyncStatus] = useState<ZhixuSyncStatus | null>(null)
  const [syncing, setSyncing] = useState(false)
  const [lastError, setLastError] = useState<string | null>(null)
  const kickedRef = useRef(false)

  const refresh = useCallback(async () => {
    if (authPhase !== "authed") return
    try {
      const st = await authApi.zhixuStatus()
      setZhixu(st)
      if (st?.revoked && !kickedRef.current) {
        kickedRef.current = true
        toast.error("你的账号已在其他设备登录，请重新登录")
        await logout()
        navigate("/login", { replace: true })
        return
      }
      if (!st?.revoked) kickedRef.current = false
    } catch {
      setZhixu(null)
    }

    try {
      const ss = await authApi.zhixuSyncStatus()
      setSyncStatus(ss)
    } catch {
      setSyncStatus(null)
    }
  }, [authPhase, logout, navigate])

  useEffect(() => {
    if (authPhase !== "authed") {
      setZhixu(null)
      setSyncStatus(null)
      setLastError(null)
      return
    }
    void refresh()
    const timer = window.setInterval(() => {
      void refresh()
    }, 60_000)
    const onSynced = () => {
      void refresh()
    }
    window.addEventListener(PAGE_SYNC_EVENT, onSynced)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener(PAGE_SYNC_EVENT, onSynced)
    }
  }, [authPhase, refresh])

  const triggerSync = useCallback(async () => {
    if (syncing) return
    setSyncing(true)
    setLastError(null)
    try {
      const res = await authApi.zhixuSync()
      const pushed = res.push?.pushed ?? res.pushed ?? 0
      const pulled = res.pull?.pulled ?? res.pulled ?? 0
      const failed =
        res.push || res.pull
          ? (res.push?.failed ?? 0) + (res.pull?.failed ?? 0)
          : res.failed ?? 0
      if (failed > 0) {
        const msg = `同步完成，但有 ${failed} 条未上传，稍后会自动重试`
        setLastError(msg)
        toast.error(msg)
      } else {
        setLastError(null)
        toast.success(`同步完成：上传 ${pushed} 条，拉取 ${pulled} 条`)
      }
      if (pulled > 0) {
        window.dispatchEvent(new CustomEvent(PAGE_SYNC_EVENT, { detail: { tables: [], pulled } }))
      }
      await refresh()
    } catch (err) {
      const h = humanizeError(err, { context: "sync" })
      setLastError(h.message)
      if (h.action?.to) {
        const dest = h.action.to
        const isRelogin = h.action.kind === "relogin"
        toast.error(h.message, {
          action: {
            label: h.action.label,
            onClick: () => {
              if (isRelogin) {
                void logout().finally(() => navigate(dest, { replace: true }))
              } else {
                navigate(dest)
              }
            },
          },
        })
      } else {
        toast.error(h.message)
      }
    } finally {
      setSyncing(false)
    }
  }, [logout, navigate, refresh, syncing])

  const state: CloudSyncVisualState = useMemo(() => {
    if (lastError || zhixu?.revoked) return "error"
    if (!zhixu?.logged_in) return "offline"
    if ((syncStatus?.pending ?? 0) > 0) return "pending"
    return "synced"
  }, [lastError, syncStatus?.pending, zhixu?.logged_in, zhixu?.revoked])

  const lastSyncLabel = useMemo(() => getLatestSyncLabel(syncStatus), [syncStatus])

  const value = useMemo<SyncStatusValue>(
    () => ({
      zhixu,
      syncStatus,
      syncing,
      lastError,
      state,
      lastSyncLabel,
      refresh,
      triggerSync,
      reportSyncError: setLastError,
    }),
    [zhixu, syncStatus, syncing, lastError, state, lastSyncLabel, refresh, triggerSync],
  )

  return <SyncStatusContext.Provider value={value}>{children}</SyncStatusContext.Provider>
}

export function useSyncStatus(): SyncStatusValue {
  return useContext(SyncStatusContext)
}
