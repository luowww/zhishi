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
import { PAGE_SYNC_EVENT } from "@/hooks/usePageSync"
import {
  SYNC_FAILURE_EVENT,
  SYNC_OK_EVENT,
  SYNC_RETRY_EVENT,
  getSuspendedFailure,
  reportSyncFailure,
  resumeSyncEndpoint,
  type SyncFailure,
} from "@/lib/syncFailure"

export type CloudSyncVisualState = "synced" | "pending" | "error" | "offline"

export interface SyncStatusValue {
  zhixu: ZhixuStatus | null
  syncStatus: ZhixuSyncStatus | null
  syncing: boolean
  lastError: string | null
  /** 结构化的失败原因（kind 决定文案与可行动作，见 lib/syncFailure） */
  failure: SyncFailure | null
  state: CloudSyncVisualState
  lastSyncLabel: string
  refresh: () => Promise<void>
  triggerSync: () => Promise<void>
  /** 解除熔断 + 立刻重试一次（侧栏 / 设置页的「重试」入口） */
  retrySync: () => Promise<void>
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
  failure: null,
  state: "offline",
  lastSyncLabel: "",
  refresh: async () => {},
  triggerSync: async () => {},
  retrySync: async () => {},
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
  const [failure, setFailure] = useState<SyncFailure | null>(null)
  const kickedRef = useRef(false)
  /** 同一个原因只弹一次 toast（20 秒轮询失败不能刷屏） */
  const toastKeyRef = useRef<string>("")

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
      setFailure(null)
      return
    }
    void refresh()
    // 上一个页面已经判定「云端没有同步接口」：刷新后直接把原因挂上，
    // 别让用户先看到「待同步 N 条」再去撞一次 502 才明白。
    const knownFailure = getSuspendedFailure()
    if (knownFailure) {
      setFailure(knownFailure)
      setLastError(knownFailure.message)
    }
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
    // 手动同步 = 明确的「再试一次」：先解除熔断，别让上一次的 404 把这次也挡在门外
    resumeSyncEndpoint()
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
        setFailure(null)
        toastKeyRef.current = ""
        toast.success(`同步完成：上传 ${pushed} 条，拉取 ${pulled} 条`)
      }
      if (pulled > 0) {
        window.dispatchEvent(new CustomEvent(PAGE_SYNC_EVENT, { detail: { tables: [], pulled } }))
      }
      await refresh()
    } catch (err) {
      // 统一出口：识别原因、必要时熔断、广播给所有 UI（toast 由下面的监听器发，
      // 保证「页面轮询失败」和「手动同步失败」用的是同一套文案，不会弹两次）
      const f = reportSyncFailure(err)
      setLastError(f.message)
    } finally {
      setSyncing(false)
    }
  }, [refresh, syncing])

  const retrySync = useCallback(async () => {
    resumeSyncEndpoint()
    setFailure(null)
    toastKeyRef.current = ""
    await triggerSync()
  }, [triggerSync])

  /**
   * 同步失败的统一提示出口。
   *
   * 调用点（页面级 pull / 对话轮询 / 打开资料拉向量 / 手动同步）只负责在 catch 里
   * 调 `reportSyncFailure`，这里集中决定：红点、文案、重试入口、是否引导重新登录。
   * 同一个原因每场会话只弹一次 toast —— 20 秒一轮的轮询失败不该把用户轰炸一遍。
   */
  useEffect(() => {
    if (authPhase !== "authed") return
    const onFailure = (e: Event) => {
      const detail = (e as CustomEvent<SyncFailure>).detail
      if (!detail) return
      setFailure(detail)
      setLastError(detail.message)

      const key = `${detail.kind}:${detail.message}`
      if (detail.silent || toastKeyRef.current === key) return
      toastKeyRef.current = key

      const isAuth = detail.kind === "auth"
      toast.error(detail.message, {
        id: `cloud-sync-${detail.kind}`,
        description: isAuth
          ? undefined
          : detail.kind === "unsupported"
            ? "云端补齐同步接口后会自动恢复；本地功能不受影响"
            : "本地数据不受影响，恢复后会自动重试",
        action: isAuth
          ? {
              label: "重新登录",
              onClick: () => {
                void logout().finally(() => navigate("/login", { replace: true }))
              },
            }
          : { label: "重试", onClick: () => void retrySync() },
      })
    }
    const onRetry = () => void retrySync()
    const onOk = () => {
      setFailure(null)
      toastKeyRef.current = ""
    }
    window.addEventListener(SYNC_FAILURE_EVENT, onFailure)
    window.addEventListener(SYNC_RETRY_EVENT, onRetry)
    window.addEventListener(SYNC_OK_EVENT, onOk)
    return () => {
      window.removeEventListener(SYNC_FAILURE_EVENT, onFailure)
      window.removeEventListener(SYNC_RETRY_EVENT, onRetry)
      window.removeEventListener(SYNC_OK_EVENT, onOk)
    }
  }, [authPhase, logout, navigate, retrySync])

  const state: CloudSyncVisualState = useMemo(() => {
    if (lastError || failure || zhixu?.revoked) return "error"
    if (!zhixu?.logged_in) return "offline"
    if ((syncStatus?.pending ?? 0) > 0) return "pending"
    return "synced"
  }, [failure, lastError, syncStatus?.pending, zhixu?.logged_in, zhixu?.revoked])

  const lastSyncLabel = useMemo(() => getLatestSyncLabel(syncStatus), [syncStatus])

  const value = useMemo<SyncStatusValue>(
    () => ({
      zhixu,
      syncStatus,
      syncing,
      lastError,
      failure,
      state,
      lastSyncLabel,
      refresh,
      triggerSync,
      retrySync,
      reportSyncError: (msg: string | null) => {
        setLastError(msg)
        if (!msg) {
          setFailure(null)
          toastKeyRef.current = ""
        }
      },
    }),
    [zhixu, syncStatus, syncing, lastError, failure, state, lastSyncLabel, refresh, triggerSync, retrySync],
  )

  return <SyncStatusContext.Provider value={value}>{children}</SyncStatusContext.Provider>
}

export function useSyncStatus(): SyncStatusValue {
  return useContext(SyncStatusContext)
}
