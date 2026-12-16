import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { X } from "lucide-react"
import { toast } from "sonner"
import { BottomSheet } from "@/components/ui/bottom-sheet"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { PlanningError, type PlanningApi, type PlanningPreview, type PreviewMode, type PreviewRequest } from "@/lib/planningApi"
import { cn } from "@/lib/utils"
import { shortDate } from "./calendarModel"
import { refreshSchedule } from "./useSchedule"

export function ScheduleDialog({
  open = true,
  title,
  description,
  onClose,
  closeDisabled = false,
  restoreFocus,
  footer,
  maxWidthClass = "sm:max-w-[480px]",
  children,
}: {
  open?: boolean
  title: string
  description: string
  onClose: () => void
  closeDisabled?: boolean
  restoreFocus?: () => void
  footer?: ReactNode
  maxWidthClass?: string
  children: ReactNode
}) {
  const [mobile, setMobile] = useState(() => window.matchMedia("(max-width: 767px)").matches)
  const trigger = useRef<HTMLElement | null>(null)
  useEffect(() => {
    const query = window.matchMedia("(max-width: 767px)")
    const update = () => setMobile(query.matches)
    query.addEventListener("change", update)
    return () => query.removeEventListener("change", update)
  }, [])
  const restore = () => {
    if (restoreFocus) restoreFocus()
    else if (trigger.current?.isConnected) trigger.current.focus()
  }
  return mobile ? (
    <BottomSheet
      open={open}
      title={title}
      description={description}
      restoreFocus={restoreFocus}
      onClose={() => { if (!closeDisabled) onClose() }}
      className="[&_h2]:whitespace-normal [&_h2]:overflow-visible"
    >
      <div className="max-lg:[&_button]:min-h-11 max-lg:[&_button]:min-w-11">
        {children}
        {footer && (
          <div className="mt-4 border-t border-line-light pt-3">
            {footer}
          </div>
        )}
      </div>
    </BottomSheet>
  ) : (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !closeDisabled) onClose() }}>
      <DialogContent
        showCloseButton={false}
        className={cn("flex max-h-[85dvh] flex-col gap-0 overflow-hidden p-0", maxWidthClass)}
        onOpenAutoFocus={() => { if (document.activeElement instanceof HTMLElement) trigger.current = document.activeElement }}
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          restore()
        }}
      >
        <div className="relative shrink-0 border-b border-line-light px-6 py-4 pr-12">
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription className="mt-1 text-[13px] leading-relaxed">{description}</DialogDescription>
          <button
            type="button"
            disabled={closeDisabled}
            onClick={onClose}
            aria-label="关闭弹窗"
            className="absolute top-3.5 right-3.5 inline-flex h-8 w-8 items-center justify-center rounded-full text-ink-disabled transition-colors can-hover:hover:bg-hover-soft can-hover:hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sea/35 disabled:pointer-events-none disabled:opacity-40"
          >
            <X className="h-4 w-4" strokeWidth={1.9} />
          </button>
        </div>
        <div className="ios-scroll min-h-0 flex-1 overflow-y-auto px-6 py-4">
          {children}
        </div>
        {footer && (
          <div className="shrink-0 border-t border-line-light px-6 py-3.5">
            {footer}
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}

export function RationaleTags({ tags }: { tags: string[] }) {
  return tags.length > 0 && (
    <div className="flex flex-wrap gap-1">
      {[...new Set(tags)].map((tag) => (
        <span key={tag} className="rounded-full bg-sea-subtle px-2 py-0.5 text-[11px] font-medium text-sea">
          {tag}
        </span>
      ))}
    </div>
  )
}

type PreviewScope = Omit<PreviewRequest, "mode">

export function RescheduleFlow({
  open,
  api,
  scope,
  refreshScope,
  onClose,
  onCalendar,
  restoreFocus,
  title,
  description,
  autoPreview = false,
  children,
}: {
  open: boolean
  api: PlanningApi
  scope: PreviewScope
  refreshScope: () => Promise<PreviewScope>
  onClose: () => void
  onCalendar?: () => void
  restoreFocus?: () => void
  title: string
  description: string
  /** 日历页主动点击「智能顺延」时为 true，打开即自动生成预览，免去二次确认点击 */
  autoPreview?: boolean
  children?: ReactNode
}) {
  const [preview, setPreview] = useState<PlanningPreview>()
  const [selected, setSelected] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState("")
  const [unavailable, setUnavailable] = useState(false)
  const [latestScope, setLatestScope] = useState(scope)
  const pending = useRef(false)
  const modeRef = useRef<PreviewMode>("reschedule")
  const keys = useRef(new Map<string, string>())
  const mounted = useRef(false)
  const dismissed = useRef(false)
  const autoTriggered = useRef(false)

  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [api])
  useLayoutEffect(() => { dismissed.current = !open }, [open])
  const current = () => mounted.current && api.isCurrent() && !dismissed.current

  function keyFor(operation: string, body: unknown) {
    const fingerprint = JSON.stringify([operation, body])
    const key = keys.current.get(fingerprint) ?? Array.from(
      crypto.getRandomValues(new Uint8Array(16)),
      (byte) => byte.toString(16).padStart(2, "0"),
    ).join("")
    keys.current.set(fingerprint, key)
    return key
  }

  async function load(mode: PreviewMode, nextScope: PreviewScope, optedOut = new Set<string>()) {
    const body = { mode, ...nextScope }
    const next = await api.createPreview(body, keyFor("create", body))
    if (!current()) return
    setPreview(next)
    setSelected(next.changes.filter((change) => !optedOut.has(change.task_id)).map((change) => change.change_id))
  }

  async function run(operation: () => Promise<void>) {
    if (pending.current || !current()) return
    pending.current = true
    setBusy(true)
    setMessage("")
    try {
      await operation()
    } catch (error) {
      if (!current()) return
      if (error instanceof PlanningError && error.kind === "unavailable") {
        refreshSchedule(api, () => mounted.current)
        setUnavailable(true)
        setPreview(undefined)
        setMessage("动态排期暂时用不了，可以先到日历查看任务。")
      } else {
        setMessage("排期暂时没连上，稍等一下再试。")
      }
    } finally {
      pending.current = false
      if (current()) setBusy(false)
    }
  }

  async function recover(error: unknown, mode: PreviewMode) {
    if (!current()) return
    if (!(error instanceof PlanningError) || (error.kind !== "conflict" && error.kind !== "expired")) throw error
    const optedOut = new Set(
      preview?.changes.filter((change) => !selected.includes(change.change_id)).map((change) => change.task_id),
    )
    setPreview(undefined)
    keys.current.clear()
    const nextScope = await refreshScope()
    if (!current()) return
    setLatestScope(nextScope)
    if (nextScope.task_ids?.length === 0) {
      setMessage("这些任务的状态已经更新，当前没有需要顺延的任务。")
      return
    }
    await load(mode, nextScope, optedOut)
    if (current()) {
      setMessage(
        error.kind === "conflict"
          ? "学习安排刚有变化，我更新了方案。请再看一眼。"
          : "上一份方案已经过期，我重新排了一次。请再看一眼。",
      )
    }
  }

  function start(mode: PreviewMode) {
    if (pending.current || !current()) return
    modeRef.current = mode
    void run(async () => {
      try { await load(mode, latestScope) }
      catch (error) { await recover(error, mode) }
    })
  }

  useEffect(() => {
    if (!open || !autoPreview || autoTriggered.current || preview || unavailable || latestScope.task_ids?.length === 0) {
      return
    }
    autoTriggered.current = true
    start("reschedule")
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, autoPreview])

  function confirm() {
    if (!preview || selected.length === 0) return
    const body = { expected_version: preview.base_version, selected_change_ids: selected }
    void run(async () => {
      try {
        await api.confirmPreview(preview.id, body, keyFor(preview.id, body))
      } catch (error) {
        await recover(error, modeRef.current)
        return
      }
      if (!current()) return
      dismissed.current = true
      refreshSchedule(api, () => mounted.current)
      toast.success("学习安排已更新，按自己的节奏慢慢来。")
      onClose()
    })
  }

  function close(afterClose?: () => void) {
    if (pending.current || !current()) return
    dismissed.current = true
    if (preview) void api.rejectPreview(preview.id).catch(() => {})
    onClose()
    afterClose?.()
  }

  const noEligibleTasks = latestScope.task_ids?.length === 0

  const footer = preview ? (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="text-[12px] tabular-nums text-ink-disabled">
        {preview.changes.length > 0 ? `已选 ${selected.length} / ${preview.changes.length} 项` : ""}
      </span>
      <div className="flex flex-wrap items-center justify-end gap-2">
        {onCalendar && (
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => close(onCalendar)}>
            去日历自己调
          </Button>
        )}
        <Button variant="ghost" size="sm" disabled={busy} onClick={() => close()}>
          {onCalendar ? "今天先不用提醒" : "关闭"}
        </Button>
        {preview.changes.length > 0 && (
          <Button size="sm" disabled={busy || !selected.length} onClick={confirm}>
            {busy ? "正在应用…" : "就按这个安排"}
          </Button>
        )}
      </div>
    </div>
  ) : autoPreview ? (
    <div className="flex items-center justify-end gap-2">
      <Button variant="ghost" size="sm" disabled={busy} onClick={() => close()}>
        关闭
      </Button>
      {!busy && !unavailable && !noEligibleTasks && (
        <Button size="sm" onClick={() => start("reschedule")}>
          重试
        </Button>
      )}
    </div>
  ) : (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex flex-wrap items-center gap-1">
        <Button variant="ghost" size="sm" disabled={busy} onClick={() => close()}>
          {onCalendar ? "今天先不用提醒" : "关闭"}
        </Button>
        {onCalendar && (
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => close(onCalendar)}>
            去日历自己调
          </Button>
        )}
      </div>
      <div className="flex flex-wrap items-center justify-end gap-2">
        {onCalendar && (
          <Button variant="secondary" size="sm" disabled={busy || unavailable || noEligibleTasks} onClick={() => start("move_to_today")}>
            并入今天一起做
          </Button>
        )}
        <Button size="sm" disabled={busy || unavailable || noEligibleTasks} onClick={() => start("reschedule")}>
          {busy ? "正在安排…" : "看看智能顺延方案"}
        </Button>
      </div>
    </div>
  )

  return (
    <ScheduleDialog
      open={open}
      title={title}
      description={preview?.strategy_rationale || description}
      onClose={() => close()}
      closeDisabled={busy}
      restoreFocus={restoreFocus}
      footer={footer}
    >
      {message && (
        <p role="status" className="mb-3 rounded-[8px] bg-surface-subtle px-3 py-2 text-[12.5px] leading-relaxed text-ink-soft">
          {message}
        </p>
      )}

      {preview ? (
        <div className="space-y-3 animate-in fade-in-0 [animation-duration:var(--dur-enter)] ease-out-snappy motion-reduce:![animation-duration:120ms]">
          {preview.summary && (
            <p className="text-[13px] leading-relaxed text-ink-soft">{preview.summary}</p>
          )}
          {preview.changes.length > 0 ? (
            <ul className="divide-y divide-line-light border-y border-line-light">
              {preview.changes.map((change) => (
                <li key={change.change_id} className="py-3">
                  <div className="flex items-start justify-between gap-3">
                    <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5">
                      <Checkbox
                        className="shadow-none"
                        aria-label={change.title}
                        checked={selected.includes(change.change_id)}
                        disabled={busy}
                        onCheckedChange={(checked) =>
                          setSelected((previous) =>
                            checked ? [...previous, change.change_id] : previous.filter((id) => id !== change.change_id),
                          )
                        }
                      />
                      <span className="truncate text-[14px] font-medium text-ink">{change.title}</span>
                    </label>
                    <span className="shrink-0 rounded-full bg-surface-subtle px-2 py-0.5 text-[12px] font-medium tabular-nums text-ink-soft">
                      {shortDate(change.from_date)} → {shortDate(change.to_date)}
                    </span>
                  </div>
                  <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1.5 pl-6">
                    <span className="text-[12px] tabular-nums text-ink-disabled">
                      {change.load_before}→{change.load_after} / {change.budget_minutes} 分钟
                    </span>
                    <RationaleTags tags={change.reason_tags} />
                  </div>
                  {change.reason && (
                    <p className="mt-1 pl-6 text-[12.5px] leading-relaxed text-ink-soft">{change.reason}</p>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <p className="py-2 text-[13px] text-ink-soft">现在没有可以调整的任务。</p>
          )}
          {preview.unresolved.length > 0 && (
            <p className="text-[12.5px] text-ink-soft">
              还有 {preview.unresolved.length} 项维持原安排，可以去日历查看。
            </p>
          )}
        </div>
      ) : autoPreview && busy ? (
        <div role="status" aria-label="正在生成智能顺延方案" className="space-y-3 py-1">
          <div className="h-4 w-3/4 rounded bg-paper-2 skeleton-glow" />
          <div className="space-y-2 border-t border-line-light pt-3">
            <div className="flex items-center justify-between gap-4">
              <div className="h-4 w-40 rounded bg-paper-2 skeleton-glow" />
              <div className="h-5 w-24 rounded-full bg-paper-2 skeleton-glow" />
            </div>
            <div className="h-3.5 w-5/6 rounded bg-paper-2 skeleton-glow" />
          </div>
          <p className="text-[12px] text-ink-disabled">正在结合近期负荷为你生成顺延预览…</p>
        </div>
      ) : (
        children ?? null
      )}
    </ScheduleDialog>
  )
}
