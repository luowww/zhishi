import { useCallback, useEffect, useRef, useState } from "react"
import { AlertTriangle, ArrowUpCircle, CheckCircle2, Download, Loader2 } from "lucide-react"

import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
} from "@/components/ui/dialog"
import type { UpdateState } from "@/types/electron"
import { UpdateHistoryDialog } from "./UpdateHistoryDialog"
import { UpdateNotesList } from "./UpdateNotesList"
import {
  cleanReleases,
  formatUpdateSize,
  readUpdateSnooze,
  resolveUpdateNotes,
  writeUpdateSnooze,
} from "./updateNotes"

type PromptKind = "available" | "downloading" | "ready" | "installing" | "error" | null

/**
 * 应用内更新弹窗（桌面端与安卓端共用）：
 * 读取 window.zhishi 的更新状态与事件，按状态展示「发现新版本 / 下载中 / 已就绪 / 安装中 / 失败」。
 * - 更新说明优先级：结构化 highlights > notes 纯文本 > 内置通用文案；
 * - 「稍后提醒」按版本静默 24 小时（localStorage），设置页仍可手动更新；
 * - 「立即更新」走 startUpdate（整包下载确认），「后台下载」在下载中把整包转入 ready 不自动重启。
 */
export function UpdatePrompt() {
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
      bridge.onUpdateStatus,
  )
  const isAndroid = Boolean(bridge?.isAndroid)

  const [state, setState] = useState<UpdateState | null>(null)
  const [kind, setKind] = useState<PromptKind>(null)
  const [snooze, setSnooze] = useState<{ version: string; until: number } | null>(() =>
    readUpdateSnooze(),
  )
  const [backgroundVersion, setBackgroundVersion] = useState("")
  const [historyOpen, setHistoryOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const primaryRef = useRef<HTMLButtonElement>(null)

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

  useEffect(() => {
    if (!state) return
    const version = state.latestVersion || ""
    const snoozed = Boolean(snooze && snooze.version === version && snooze.until > Date.now())
    const status = state.status
    if (status === "available" || status === "ready") {
      setKind(snoozed ? null : status)
      return
    }
    if (status === "downloading") {
      if (state.updateType !== "installer") {
        // 前端/运行时小包静默下载，不弹窗打断；只有用户确认过的整包下载才显示进度弹窗
        setKind((prev) => (prev === "available" || prev === "downloading" ? null : prev))
      } else {
        setKind(backgroundVersion === version ? null : "downloading")
      }
      return
    }
    if (status === "installing") {
      setKind("installing")
      return
    }
    if (status === "error") {
      // 只有弹窗已经打开时（下载/安装失败）才切到错误态；后台检查失败不打断用户
      setKind((prev) => (prev && prev !== "error" ? "error" : prev))
      return
    }
    if (status === "idle" || status === "up-to-date") {
      setKind((prev) => (prev === "error" ? prev : null))
    }
    // checking：保持当前弹窗，避免闪烁
  }, [state, snooze, backgroundVersion])

  useEffect(() => {
    if (!kind || kind === "installing") return
    const timer = window.setTimeout(() => primaryRef.current?.focus(), 0)
    return () => window.clearTimeout(timer)
  }, [kind])

  const handleSnooze = useCallback(() => {
    const version = state?.latestVersion || ""
    if (version) {
      const next = writeUpdateSnooze(version)
      if (next) setSnooze(next)
    }
    setKind(null)
  }, [state])

  const handlePrimary = useCallback(async () => {
    if (!bridge) return
    if (kind === "error") {
      setKind(null)
      return
    }
    if (busy) return
    setBusy(true)
    try {
      if (kind === "available") {
        void Promise.resolve(bridge.startUpdate?.()).catch((err) => {
          const message = err instanceof Error ? err.message : String(err)
          setState((prev) => (prev ? { ...prev, status: "error", error: message } : prev))
        })
      } else if (kind === "ready") {
        const result = await bridge.restartToUpdate?.()
        if (result && result.ok === false) {
          setState((prev) =>
            prev
              ? { ...prev, status: "error", error: result.message || "无法开始安装" }
              : prev,
          )
        }
      }
    } finally {
      setBusy(false)
    }
  }, [bridge, busy, kind])

  const handleBackground = useCallback(async () => {
    if (!bridge) return
    const version = state?.latestVersion || ""
    try {
      await bridge.backgroundUpdate?.()
    } catch {
      /* ignore */
    }
    setBackgroundVersion(version)
  }, [bridge, state])

  const handleOpenChange = (open: boolean) => {
    if (open) return
    if (kind === "available" || kind === "ready") {
      handleSnooze()
    } else if (kind === "error") {
      setKind(null)
    }
    // downloading / installing 期间不允许用 Esc 或关闭按钮中断弹窗
  }

  if (!bridgeReady || kind === null) return null

  const version = state?.latestVersion || ""
  const resolved = resolveUpdateNotes(state)
  const releases = cleanReleases(state?.releases)
  const hasHistory = releases.some((release) => release.highlights.length > 0)
  const progress = state?.progress
  const percent = progress
    ? Math.min(
        100,
        Math.max(
          0,
          Math.round(
            progress.percent || (progress.total > 0 ? (progress.received / progress.total) * 100 : 0),
          ),
        ),
      )
    : 0
  const sizeLine =
    progress && progress.total > 0
      ? `${formatUpdateSize(progress.received)} / ${formatUpdateSize(progress.total)}`
      : formatUpdateSize(state?.size)

  const isInstaller = state?.updateType === "installer"
  let icon = <ArrowUpCircle className="h-5 w-5" />
  let title = ""
  let subtitle = ""
  let hint = ""

  if (kind === "available") {
    title = version ? `发现新版本 v${version}` : "发现新版本"
    const parts: string[] = []
    if (state?.currentVersion) parts.push(`当前 v${state.currentVersion}`)
    const size = formatUpdateSize(state?.size)
    if (size) parts.push(`约 ${size}`)
    parts.push("学习数据不受影响")
    subtitle = parts.join(" · ")
    hint = "本次为完整版本更新，点击「立即更新」后会自动下载并安装重启。"
  } else if (kind === "downloading") {
    icon = <Download className="h-5 w-5" />
    title = version ? `正在下载 v${version}` : "正在下载更新"
    subtitle = "可以继续学习，下载完成后会提醒你安装并重启"
  } else if (kind === "ready") {
    icon = <CheckCircle2 className="h-5 w-5" />
    if (isAndroid) {
      title = version ? `新版本 v${version} 安装包已下载` : "新版本安装包已下载"
      subtitle = "点击「立即安装」完成更新"
    } else if (isInstaller) {
      title = version ? `更新 v${version} 已下载完成` : "更新已下载完成"
      subtitle = "安装包已就绪，安装后会自动重启竹渐，学习数据不受影响"
      hint = "选择「稍后提醒」后，安装包会保留，下次启动可继续安装。"
    } else {
      title = version ? `新版本 v${version} 已就绪` : "新版本已就绪"
      subtitle = "重启竹渐后生效，学习数据不受影响"
      hint = "选择「稍后提醒」后，下次启动竹渐时会自动完成更新。"
    }
  } else if (kind === "installing") {
    icon = <Loader2 className="h-5 w-5 animate-spin" />
    title = "正在安装更新"
    subtitle = "即将重启竹渐，请稍候…"
  } else if (kind === "error") {
    icon = <AlertTriangle className="h-5 w-5" />
    title = "更新失败"
    subtitle = state?.error || "请稍后重试"
  }

  const showNotes = kind === "available" || kind === "ready"
  const dialogOpen = kind !== null && !historyOpen

  return (
    <>
      <Dialog open={dialogOpen} onOpenChange={handleOpenChange}>
        <DialogContent
          showCloseButton={kind === "available" || kind === "ready" || kind === "error"}
          className="w-[calc(100%-2rem)] max-w-md gap-4 rounded-2xl border border-line-soft bg-paper p-6 sm:max-w-md"
          onOpenAutoFocus={(event) => {
            event.preventDefault()
            primaryRef.current?.focus()
          }}
        >
          <div className="flex items-start gap-3 pr-6">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-sea-subtle text-sea">
              {icon}
            </div>
            <div className="min-w-0">
              <DialogTitle className="text-[15px] leading-snug font-medium text-ink">
                {title}
              </DialogTitle>
              <DialogDescription className="mt-1 text-caption text-ink-soft">
                {subtitle}
              </DialogDescription>
            </div>
          </div>

          {showNotes ? (
            <>
              <div className="border-t border-line-soft pt-4">
                <UpdateNotesList
                  highlights={resolved.highlights}
                  lines={resolved.source === "notes" ? resolved.lines : []}
                  fallback={resolved.source === "fallback" ? resolved.fallback : undefined}
                />
              </div>
              {hasHistory ? (
                <button
                  type="button"
                  onClick={() => setHistoryOpen(true)}
                  className="self-start text-caption font-medium text-sea transition-colors can-hover:hover:text-sea-bright focus:outline-none focus-visible:ring-2 focus-visible:ring-sea/35"
                >
                  查看完整更新日志 →
                </button>
              ) : null}
              {hint ? <p className="text-caption text-ink-tertiary">{hint}</p> : null}
            </>
          ) : null}

          {kind === "downloading" ? (
            <div className="space-y-2">
              <div className="h-2 w-full overflow-hidden rounded-full bg-paper-2">
                <div
                  className="h-full rounded-full bg-sea transition-[width] duration-150"
                  style={{ width: `${percent}%` }}
                />
              </div>
              <div className="flex items-center justify-between text-caption text-ink-soft">
                <span>{sizeLine}</span>
                <span>{percent}%</span>
              </div>
              <p className="text-caption text-ink-tertiary">
                点击「后台下载」可关闭弹窗继续使用，下载完成后会再提醒你安装。
              </p>
            </div>
          ) : null}

          {kind === "installing" ? (
            <p className="text-small text-ink-soft">请勿关闭竹渐，安装完成后会自动重新打开。</p>
          ) : null}

          {kind === "available" ? (
            <DialogFooter className="gap-2 sm:gap-2">
              <Button
                ref={primaryRef}
                size="sm"
                onClick={() => void handlePrimary()}
                disabled={busy}
              >
                立即更新
              </Button>
              <Button variant="secondary" size="sm" onClick={handleSnooze}>
                稍后提醒
              </Button>
            </DialogFooter>
          ) : null}

          {kind === "ready" ? (
            <DialogFooter className="gap-2 sm:gap-2">
              <Button
                ref={primaryRef}
                size="sm"
                onClick={() => void handlePrimary()}
                disabled={busy}
              >
                {isAndroid
                  ? "立即安装"
                  : isInstaller
                    ? "立即安装并重启"
                    : "立即重启并更新"}
              </Button>
              <Button variant="secondary" size="sm" onClick={handleSnooze}>
                稍后提醒
              </Button>
            </DialogFooter>
          ) : null}

          {kind === "downloading" ? (
            <DialogFooter className="gap-2 sm:gap-2">
              <Button ref={primaryRef} size="sm" onClick={() => void handleBackground()}>
                后台下载
              </Button>
            </DialogFooter>
          ) : null}

          {kind === "error" ? (
            <DialogFooter className="gap-2 sm:gap-2">
              <Button ref={primaryRef} size="sm" onClick={() => void handlePrimary()}>
                知道了
              </Button>
            </DialogFooter>
          ) : null}
        </DialogContent>
      </Dialog>
      <UpdateHistoryDialog
        open={historyOpen}
        onOpenChange={setHistoryOpen}
        releases={releases}
        latestVersion={state?.latestVersion}
      />
    </>
  )
}
