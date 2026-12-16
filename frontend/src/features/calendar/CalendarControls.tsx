import { Link, useLocation } from "react-router-dom"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import "./calendar.css"
import { loadLabels, type dayMarkers } from "./calendarModel"

export function CalendarSwitch({ calendar = false }: { calendar?: boolean }) {
  const { search } = useLocation()
  return <nav aria-label="学习视图" className="flex items-center gap-1">
    <Button asChild variant={calendar ? "ghost" : "soft"} size="sm" className="max-lg:min-h-11 max-lg:min-w-11">
      <Link to="/" aria-current={calendar ? undefined : "page"}>今日</Link>
    </Button>
    <Button asChild variant={calendar ? "soft" : "ghost"} size="sm" className="max-lg:min-h-11 max-lg:min-w-11">
      <Link to={calendar ? `/calendar${search}` : "/calendar"} aria-current={calendar ? "page" : undefined}>日历</Link>
    </Button>
  </nav>
}

const loadColors = { light: "bg-sea/25", balanced: "bg-sea/55", full: "bg-sea", overloaded: "bg-warning" }

export function DayMarkers({ markers }: { markers: ReturnType<typeof dayMarkers> }) {
  return <span className="flex min-h-2 items-center justify-center gap-1" aria-hidden="true">
    {markers.complete && <span title="已完成" className="size-1.5 rounded-full bg-success" />}
    {markers.load && <span title={loadLabels[markers.load]} className={cn("size-1.5 rounded-full", loadColors[markers.load])} />}
    {markers.overdue && <span title="有未完成任务" className="size-1.5 rounded-full bg-ember" />}
  </span>
}

