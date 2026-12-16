import { Link } from "react-router-dom"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import type { PlanningDay } from "@/lib/planningApi"
import type { DailyTaskItem } from "@/types"
import { dayMarkers, dayTasks, markerDescription, monday, shift, weekdays } from "./calendarModel"
import { DayMarkers } from "./CalendarControls"

export function WeekRhythmStrip({ today, selected, days, fallbackTasks, onSelect }: {
  today: string; selected: string; days?: PlanningDay[]; fallbackTasks: DailyTaskItem[]; onSelect: (date: string) => void;
}) {
  const start = monday(today)
  return <nav aria-label="本周学习节奏" className="study-date-selector border-y border-line-light bg-surface py-1">
    <div className="study-rhythm-row flex flex-wrap items-center justify-end gap-x-2">
    <div className="study-date-grid w-full">
      {weekdays.map((weekday, index) => {
        const date = shift(start, index)
        const markers = dayMarkers(days?.find((day) => day.date === date), date <= today ? dayTasks(fallbackTasks, date) : [])
        return <button type="button" key={date} aria-label={date} aria-description={markerDescription(markers)}
          aria-current={date === today ? "date" : undefined} aria-pressed={date === selected} onClick={() => onSelect(date)}
          className={cn("flex min-h-[44px] min-w-[44px] flex-col items-center justify-center gap-0.5 rounded-sm px-0.5 text-[11px] tabular-nums transition-[background-color,color,transform] [transition-duration:var(--dur-press)] ease-out-snappy hover:bg-hover-soft active:scale-[0.97] motion-reduce:active:scale-100 focus-ring",
            date === selected && "bg-sea-subtle text-sea")}>
          <span>周{weekday}</span>
          <span className="flex items-center gap-0.5">
            <span className={cn("inline-flex min-w-5 justify-center rounded-full", date === today && "ring-1 ring-inset ring-sea")}>{Number(date.slice(-2))}</span>
            <DayMarkers markers={markers} />
          </span>
          <span className="h-3.5 leading-[14px] text-ink-soft">{markers.role}</span>
        </button>
      })}
    </div>
    <Button asChild variant="ghost" size="sm" className="max-lg:min-h-11"><Link to={`/calendar?date=${selected}`}>展开整月</Link></Button>
    </div>
  </nav>
}
