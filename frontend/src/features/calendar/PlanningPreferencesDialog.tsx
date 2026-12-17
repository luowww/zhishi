import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { PlanningError, type PlanningApi } from "@/lib/planningApi"
import { weekdays } from "./calendarModel"
import { ScheduleDialog } from "./RescheduleFlow"

export function PlanningPreferencesDialog({ open, api, onClose, onSaved, restoreFocus }: {
  open: boolean; api: PlanningApi; onClose: () => void; onSaved: () => void; restoreFocus: () => void;
}) {
  const [draft, setDraft] = useState<Awaited<ReturnType<PlanningApi["getPreferences"]>>>()
  const [notice, setNotice] = useState("")
  const [busy, setBusy] = useState(false)
  const mounted = useRef(false)
  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [api])
  const current = () => mounted.current && api.isCurrent()
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    if (!open) return
    let active = true
    void api.getPreferences().then((data) => { if (active) setDraft(data) }, () => {
      if (active) setNotice("排期偏好暂时没取到，可以再试一次。")
    })
    return () => { active = false }
  }, [open, api, revision])

  function toggleDay(kind: "catchup_weekdays" | "rest_weekdays", day: number) {
    if (!draft) return
    const other = kind === "catchup_weekdays" ? "rest_weekdays" : "catchup_weekdays"
    const selected = draft[kind].includes(day)
    setDraft({ ...draft, [kind]: selected ? draft[kind].filter((value) => value !== day) : [...draft[kind], day].sort(),
      [other]: selected ? draft[other] : draft[other].filter((value) => value !== day) })
  }

  async function save() {
    if (!draft || busy) return
    setBusy(true)
    const { version, ...preferences } = draft
    try {
      await api.updatePreferences({ ...preferences, expected_version: version })
      if (!current()) return
      onSaved()
      onClose()
    } catch (error) {
      if (!current()) return
      if (error instanceof PlanningError && error.kind === "conflict") {
        setNotice("偏好刚有更新，已重新读取，请再核对一次。")
        setDraft(undefined)
        setRevision((value) => value + 1)
      } else if (error instanceof PlanningError && error.kind === "unavailable") {
        onSaved()
        onClose()
      } else {
        setNotice("暂时没能保存排期偏好，可以再试一次。")
      }
    } finally { if (current()) setBusy(false) }
  }

  const footer = draft ? (
    <div className="flex justify-end gap-2">
      <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={onClose}>取消</Button>
      <Button type="submit" form="planning-preferences-form" size="sm" disabled={busy}>保存偏好</Button>
    </div>
  ) : notice ? (
    <div className="flex justify-end gap-2">
      <Button type="button" variant="ghost" size="sm" onClick={onClose}>关闭</Button>
      <Button type="button" size="sm" onClick={() => { setNotice(""); setRevision((value) => value + 1) }}>再试一次</Button>
    </div>
  ) : undefined

  return <ScheduleDialog open={open} title="排期偏好设置" description="安排每天学多久，也给复习和休息留些空间。" onClose={() => { if (!busy) onClose() }} closeDisabled={busy} restoreFocus={restoreFocus} footer={footer}>
    {notice && <p role="status" className="mb-2 text-[13px] text-ink-soft">{notice}</p>}
    {draft ? <form id="planning-preferences-form" onSubmit={(event) => { event.preventDefault(); void save() }} className="divide-y divide-line-light">
      <label className="flex items-center justify-between gap-2 py-3 text-[13.5px]">每日分钟数
        <Input type="number" required min={0} step={1} value={draft.daily_minutes} onChange={(event) => setDraft({ ...draft, daily_minutes: Number(event.target.value) })}
          className="min-h-[44px] w-24 lg:min-h-0" />
      </label>
      <label className="flex min-h-[44px] items-center justify-between gap-2 py-3 text-[13.5px]">周末安排学习
        <Switch checked={draft.weekend_enabled} onCheckedChange={(checked) => setDraft({ ...draft, weekend_enabled: checked })} />
      </label>
      {draft.weekend_enabled && <label className="flex items-center justify-between gap-2 py-3 text-[13.5px]">周末每日分钟数
        <Input type="number" required min={0} step={1} value={draft.weekend_daily_minutes} onChange={(event) => setDraft({ ...draft, weekend_daily_minutes: Number(event.target.value) })}
          className="min-h-[44px] w-24 lg:min-h-0" />
      </label>}
      {([ ["catchup_weekdays", "弹性缓冲日"], ["rest_weekdays", "休息日"] ] as const).map(([kind, title]) => (
        <fieldset key={kind} className="py-3" aria-label={title}>
          <p className="mb-1 text-[13.5px] font-medium">{title}</p>
          <div className="grid grid-cols-[repeat(auto-fit,minmax(44px,1fr))]">
            {weekdays.map((label, index) => {
              const day = (index + 1) % 7
              return <Button key={day} type="button" variant={draft[kind].includes(day) ? "soft" : "ghost"} size="icon-sm"
                aria-label={`周${label}设为${title}`} aria-pressed={draft[kind].includes(day)} onClick={() => toggleDay(kind, day)}
                className="w-full min-w-[44px] lg:min-w-0">{label}</Button>
            })}
          </div>
        </fieldset>
      ))}
    </form> : !notice ? <p role="status" className="text-[13px] text-ink-soft">正在读取排期偏好…</p> : null}
  </ScheduleDialog>
}
