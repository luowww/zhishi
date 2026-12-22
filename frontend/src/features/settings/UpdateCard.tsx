import { useCallback, useEffect, useState } from "react"
import { Loader2, RefreshCw } from "lucide-react"

import { Button } from "@/components/ui/button"
import type { UpdateState } from "@/types/electron"

function formatMegabytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return "0 MB"
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function statusText(state: UpdateState | null): string {
  if (!state) return "正在读取更新状态…"
  const progress = state.progress
  switch (state.status) {
    case "checking":
      return "正在检查更新…"
    case "up-to-date":
      return "当前已是最新版本"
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
      return state.updateType === "installer"
        ? `新版本${version} 安装包已下载，安装并重启后生效`
        : `新版本${version} 已下载，重启后生效`
    }
    case "installing":
      return "正在安装更新，即将重启…"
    case "error":
      return state.error ? `更新失败：${state.error}` : "更新检查失败"
    default:
      return "应用启动后会自动检查更新"
  }
}

/**
 * 设置页「关于与更新」：只在 Electron 桌面端且有更新桥接时显示。
 */
export function UpdateCard() {
  const bridge = typeof window !== "undefined" ? window.zhishi : undefined
  const bridgeReady = Boolean(bridge?.isElectron && bridge?.getUpdateState && bridge?.checkForUpdates)
  const [state, setState] = useState<UpdateState | null>(null)
  const [busy, setBusy] = useState(false)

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
      await bridge.restartToUpdate()
    } finally {
      setBusy(false)
    }
  }, [bridge])

  if (!bridgeReady || !bridge || (state && state.supported === false)) return null

  const status = state?.status || "idle"
  const working = busy || ["checking", "downloading", "installing"].includes(status)
  const ready = status === "ready"
  const current = state?.currentVersion || "0.0.0"
  const shell = state?.shellVersion

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2 text-[14px] font-medium text-ink">
            <span>桌面端版本</span>
            <span className="font-mono text-small text-ink-soft">v{current}</span>
            {shell && shell !== current && (
              <span className="text-caption text-ink-disabled">客户端 {shell}</span>
            )}
          </div>
          <p
            className={
              status === "error"
                ? "mt-1 text-caption text-warning"
                : "mt-1 text-caption text-ink-soft"
            }
            role="status"
          >
            {statusText(state)}
          </p>
          {ready && state?.notes ? (
            <p className="mt-1 whitespace-pre-line text-caption text-ink-soft">{state.notes}</p>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {ready && (
            <Button size="sm" onClick={() => void restart()} disabled={busy}>
              {state?.updateType === "installer" ? "安装并重启" : "重启并更新"}
            </Button>
          )}
          <Button
            variant="secondary"
            size="sm"
            onClick={() => void check()}
            disabled={working || ready}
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
  )
}
