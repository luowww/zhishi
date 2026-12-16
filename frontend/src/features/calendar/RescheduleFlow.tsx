import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { toast } from "sonner"
import { BottomSheet } from "@/components/ui/bottom-sheet"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { PlanningError, type PlanningApi, type PlanningPreview, type PreviewMode, type PreviewRequest } from "@/lib/planningApi"
import { shortDate } from "./calendarModel"
import { refreshSchedule } from "./useSchedule"

export function ScheduleDialog({ open = true, title, description, onClose, restoreFocus, children }: {
  open?: boolean; title: string; description: string; onClose: () => void; restoreFocus?: () => void; children: ReactNode;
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
    <BottomSheet open={open} title={title} description={description} restoreFocus={restoreFocus} onClose={onClose} className="[&_h2]:whitespace-normal [&_h2]:overflow-visible">
      <div className="max-lg:[&_button]:min-h-11 max-lg:[&_button]:min-w-11">{children}</div>
    </BottomSheet>
  ) : (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onClose() }}>
      <DialogContent showCloseButton={false} className="max-h-[85dvh] overflow-y-auto sm:max-w-[560px]"
        onOpenAutoFocus={() => { if (document.activeElement instanceof HTMLElement) trigger.current = document.activeElement }}
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          restore()
        }}>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription className="text-[13.5px] leading-relaxed">{description}</DialogDescription>
        <div className="max-lg:[&_button]:min-h-11 max-lg:[&_button]:min-w-11">{children}</div>
      </DialogContent>
    </Dialog>
  )
}

export function RationaleTags({ tags }: { tags: string[] }) {
  return tags.length > 0 && <div className="flex flex-wrap gap-1.5">
    {[...new Set(tags)].map((tag) => <span key={tag} className="rounded-full bg-sea-subtle px-2 py-0.5 text-[12px] text-sea">{tag}</span>)}
  </div>
}

type PreviewScope = Omit<PreviewRequest, "mode">

export function RescheduleFlow({ open, api, scope, refreshScope, onClose, onCalendar, restoreFocus, title, description, children }: {
  open: boolean;
  api: PlanningApi; scope: PreviewScope; refreshScope: () => Promise<PreviewScope>; onClose: () => void;
  onCalendar?: () => void; restoreFocus?: () => void; title: string; description: string; children?: ReactNode;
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
  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [api])
  useLayoutEffect(() => { dismissed.current = !open }, [open])
  const current = () => mounted.current && api.isCurrent() && !dismissed.current

  function keyFor(operation: string, body: unknown) {
    const fingerprint = JSON.stringify([operation, body])
    const key = keys.current.get(fingerprint) ?? Array.from(crypto.getRandomValues(new Uint8Array(16)),
      (byte) => byte.toString(16).padStart(2, "0")).join("")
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
    const optedOut = new Set(preview?.changes.filter((change) => !selected.includes(change.change_id)).map((change) => change.task_id))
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
    if (current()) setMessage(error.kind === "conflict"
      ? "学习安排刚有变化，我更新了方案。请再看一眼。"
      : "上一份方案已经过期，我重新排了一次。请再看一眼。")
  }

  function start(mode: PreviewMode) {
    if (pending.current || !current()) return
    modeRef.current = mode
    void run(async () => {
      try { await load(mode, latestScope) }
      catch (error) { await recover(error, mode) }
    })
  }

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

  return <ScheduleDialog open={open} title={title} description={description} onClose={() => close()} restoreFocus={restoreFocus}>
    {message && <p role="status" className="mb-3 text-[13px] text-ink-soft">{message}</p>}
    {preview ? (
      <div className="space-y-3 animate-in fade-in-0 [animation-duration:var(--dur-enter)] ease-out-snappy motion-reduce:![animation-duration:120ms]">
        <div className="space-y-1 border-b border-line-light pb-3 text-[13.5px] leading-relaxed">
          <h3 className="font-semibold">调整预览</h3>
          <p>{preview.strategy_rationale}</p>
          <p className="text-ink-soft">{preview.summary}</p>
        </div>
        <ul className="divide-y divide-line-light">
          {preview.changes.map((change) => <li key={change.change_id} className="py-2">
            <label className="flex min-h-[44px] cursor-pointer items-center gap-3 py-1 lg:min-h-8">
              <Checkbox className="shadow-none" aria-label={change.title} checked={selected.includes(change.change_id)} disabled={busy}
                onCheckedChange={(checked) => setSelected((previous) => checked ? [...previous, change.change_id] : previous.filter((id) => id !== change.change_id))} />
              <span className="text-[14px] font-medium">{change.title}</span>
            </label>
            <div className="space-y-1.5 pl-7 text-[13px] leading-relaxed text-ink-soft">
              <p className="tabular-nums">{shortDate(change.from_date)} → {shortDate(change.to_date)}</p>
              <RationaleTags tags={change.reason_tags} />
              <p className="tabular-nums">{change.load_before}→{change.load_after} / {change.budget_minutes} 分钟</p>
              <p>{change.reason}</p>
            </div>
          </li>)}
        </ul>
        {preview.unresolved.length > 0 && <p className="text-[13px] text-ink-soft">还有 {preview.unresolved.length} 项维持原安排，可以去日历查看。</p>}
        {preview.changes.length === 0 && <p className="text-[13px] text-ink-soft">现在没有可以调整的任务。</p>}
        <Button disabled={busy || !selected.length} onClick={confirm}>就按这个安排</Button>
      </div>
    ) : <>
      {children}
      <div className="mt-4 flex flex-wrap gap-2">
        <Button disabled={busy || unavailable || latestScope.task_ids?.length === 0} onClick={() => start("reschedule")}>
          {busy ? "正在安排…" : "看看智能顺延方案"}
        </Button>
        {onCalendar && <Button variant="secondary" disabled={busy || unavailable || latestScope.task_ids?.length === 0} onClick={() => start("move_to_today")}>
          并入今天一起做
        </Button>}
      </div>
    </>}
    <div className="mt-4 flex flex-wrap gap-1 border-t border-line-light pt-2">
      {onCalendar && <Button variant="ghost" disabled={busy} onClick={() => close(onCalendar)}>去日历自己调</Button>}
      <Button variant="ghost" disabled={busy} onClick={() => close()}>{onCalendar ? "今天先不用提醒" : "关闭"}</Button>
    </div>
  </ScheduleDialog>
}
