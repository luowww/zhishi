import { useCallback, useEffect, useState } from "react"
import { Loader2, RefreshCw } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { UpdateHistoryDialog } from "@/features/updates/UpdateHistoryDialog"
import { UpdateNotesList } from "@/features/updates/UpdateNotesList"
import { cleanReleases, resolveUpdateNotes } from "@/features/updates/updateNotes"
import type { UpdateState } from "@/types/electron"

function formatMegabytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return "0 MB"
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function statusText(state: UpdateState | null, isAndroid: boolean): string {
  if (!state) return "正在读取更新状态…"
  const progress = state.progress
  switch (state.status) {
    case "checking":
      return "正在检查更新…"
    case "up-to-date":
      return "当前已是最新版本"
    case "available": {
      const version = state.latestVersion ? ` v${state.latestVersion}` : ""
      return `发现新版本${version}，点击「立即更新」下载并安装`
    }
    case "downloading": {
      const version = state.latestVersion ? ` v${state.latestVersion}` : ""
      if (progress && progress.total > 0) {
        return `正在下载新版本${version}… ${Math.min(99, Math.round(progress.percent))}%`
      }
      if (progress && progress.received > 0) {
        return `正在下载新版本${version}… 已下载 ${formatMegabytes(progress.received)}`
      }
      return `正在准备下载新版本${version}…`
    }
    case "ready": {
      const version = state.latestVersion ? ` v${state.latestVersion}` : ""
      if (isAndroid) return `新版本${version} 安装包已下载，点击「立即安装」`
      return state.updateType === "installer"
        ? `新版本${version} 安装包已下载，安装并重启后生效`
        : `新版本${version} 已下载，重启后生效`
    }
    case "installing":
      return isAndroid ? "正在打开系统安装器…" : "正在安装更新，即将重启…"
    case "error":
      return state.error ? `更新失败：${state.error}` : "更新检查失败"
    default:
      return "应用启动后会自动检查更新"
  }
}

/**
 * 设置页「关于与更新」：
 * - Electron 桌面端走 preload 暴露的 window.zhishi；
 * - Android WebView 由 assets/update-bridge.js 在页面加载完成后注入同形状的 window.zhishi，
 *   并派发 zhishi-bridge-ready 事件通知本组件重新读取。
 * 两者都不可用时返回 null。
 */
export function UpdateCard() {
  const [, setBridgeRevision] = useState(0)
  useEffect(() => {
    const onBridgeReady = () => setBridgeRevision((value) => value + 1)
    window.addEventListener("zhishi-bridge-ready", onBridgeReady)
    return () => window.removeEventListener("zhishi-bridge-ready", onBridgeReady)
  }, [])

  const bridge = typeof window !== "undefined" ? window.zhishi : undefined
  const bridgeReady = Boolean(
    bridge &&
      (bridge.isElectron || bridge.isAndroid) &&
      bridge.getUpdateState &&
      bridge.checkForUpdates,
  )
  const isAndroid = Boolean(bridge?.isAndroid)
  const [state, setState] = useState<UpdateState | null>(null)
  const [busy, setBusy] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)

  useEffect(() => {
    if (!bridgeReady || !bridge) return
    let alive = true
    void bridge
      .getUpdateState?.()
      .then((next) => {
        if (alive && next) setState(next)
      })
      .catch(() => {
        /* ignore */
      })
    const off = bridge.onUpdateStatus?.((next) => {
      if (alive && next) setState(next)
    })
    return () => {
      alive = false
      off?.()
    }
  }, [bridgeReady, bridge])

  const check = useCallback(async () => {
    if (!bridge?.checkForUpdates) return
    setBusy(true)
    try {
      const next = await bridge.checkForUpdates()
      if (next) setState(next)
    } catch (err) {
      setState((prev) => ({
        status: "error",
        currentVersion: prev?.currentVersion,
        shellVersion: prev?.shellVersion,
        error: err instanceof Error ? err.message : String(err),
      }))
    } finally {
      setBusy(false)
    }
  }, [bridge])

  const restart = useCallback(async () => {
    if (!bridge?.restartToUpdate) return
    setBusy(true)
    try {
      const result = await bridge.restartToUpdate()
      if (result && result.ok === false) {
        setState((prev) => ({
          ...prev,
          status: "error",
          error: result.message || "无法开始安装",
        }))
      }
    } finally {
      setBusy(false)
    }
  }, [bridge])

  const startUpdate = useCallback(async () => {
    if (!bridge?.startUpdate) return
    setBusy(true)
    try {
      await bridge.startUpdate()
    } catch (err) {
      setState((prev) => ({
        ...prev,
        status: "error",
        error: err instanceof Error ? err.message : String(err),
      }))
    } finally {
      setBusy(false)
    }
  }, [bridge])

  if (!bridgeReady || !bridge || (state && state.supported === false)) return null

  const status = state?.status || "idle"
  const working = busy || ["checking", "downloading", "installing"].includes(status)
  const ready = status === "ready"
  const available = status === "available"
  const showNotes = ready || available
  const resolved = resolveUpdateNotes(state)
  const releases = cleanReleases(state?.releases)
  const hasHistory = releases.some((release) => release.highlights.length > 0)
  const current = state?.currentVersion || "0.0.0"
  const shell = state?.shellVersion

  return (
    <>
      <div className="flex flex-col gap-3">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2 text-[14px] font-medium text-ink">
              <span>{isAndroid ? "安卓端版本" : "桌面端版本"}</span>
              <span className="font-mono text-small text-ink-soft">v{current}</span>
              {shell && shell !== current && (
                <span className="text-caption text-ink-disabled">客户端 {shell}</span>
              )}
              {available || ready ? (
                <Badge variant="primary" size="sm">
                  可更新
                </Badge>
              ) : null}
            </div>
            <p
              className={
                status === "error"
                  ? "mt-1 text-caption text-warning"
                  : "mt-1 text-caption text-ink-soft"
              }
              role="status"
            >
              {statusText(state, isAndroid)}
            </p>
            {showNotes ? (
              <div className="mt-2">
                <UpdateNotesList
                  highlights={resolved.highlights}
                  lines={resolved.source === "notes" ? resolved.lines : []}
                  fallback={resolved.source === "fallback" ? resolved.fallback : undefined}
                  className="text-caption"
                />
                {hasHistory ? (
                  <button
                    type="button"
                    onClick={() => setHistoryOpen(true)}
                    className="mt-1.5 text-caption font-medium text-sea transition-colors can-hover:hover:text-sea-bright focus:outline-none focus-visible:ring-2 focus-visible:ring-sea/35"
                  >
                    查看完整更新日志 →
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {available && (
              <Button size="sm" onClick={() => void startUpdate()} disabled={busy}>
                立即更新
              </Button>
            )}
            {ready && (
              <Button size="sm" onClick={() => void restart()} disabled={busy}>
                {isAndroid
                  ? "立即安装"
                  : state?.updateType === "installer"
                    ? "安装并重启"
                    : "重启并更新"}
              </Button>
            )}
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void check()}
              disabled={working || ready || available}
            >
              {working && status === "checking" ? (
                <Loader2 className="mr-1 size-3.5 animate-spin" />
              ) : (
                <RefreshCw className="mr-1 size-3.5" />
              )}
              {status === "checking" ? "检查中…" : "检查更新"}
            </Button>
          </div>
        </div>
      </div>
      <UpdateHistoryDialog
        open={historyOpen}
        onOpenChange={setHistoryOpen}
        releases={releases}
        latestVersion={state?.latestVersion}
      />
    </>
  )
}
