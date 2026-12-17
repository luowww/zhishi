import { useEffect, useState, useRef, useSyncExternalStore, type ReactNode, type TouchEvent } from "react"
import { ChevronLeft, ChevronRight, Maximize2, Minimize2, Minus, Plus, X } from "lucide-react"
import { useUI } from "@/context/UIContext"
import { Button } from "@/components/ui/button"
import { BottomSheet } from "@/components/ui/bottom-sheet"
import { SearchInput } from "@/components/ui/search-input"
import { SegmentedTabs } from "@/components/ui/segmented-tabs"
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from "@/components/ui/select"
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet"
import { Switch } from "@/components/ui/switch"
import { Spinner } from "@/components/ui/spinner"
import type { TagStats } from "@/types"
import { NodeDetailPanel, StateBadge } from "./NodeDetailPanel"
import { classify, labels, nodeName, percent, type Point, type Status } from "./types"
import { stageLayout, focusGraph } from "./stageLayout"
import type { Diagnosis } from "./useCognitiveDiagnosis"

function subscribe(change: () => void) {
  window.addEventListener("resize", change)
  return () => window.removeEventListener("resize", change)
}
export function useWidth() {
  return useSyncExternalStore(subscribe, () => window.innerWidth)
}
export const detailMode = (width: number, tinaOpen: boolean) =>
  width < 768 ? "bottom" : width < 1200 || (width < 1440 && tinaOpen) ? "sheet" : "rail"
type Filter = Status | "all"
function StatusFilter({ value, change }: { value: Filter; change: (value: Filter) => void }) {
  return (
    <Select value={value} onValueChange={(v) => change(v as Filter)}>
      <SelectTrigger className="max-md:min-h-11" aria-label="按掌握状态筛选">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {Object.entries({ all: "全部状态", ...labels }).map(([id, label]) => (
          <SelectItem className="max-md:min-h-11" key={id} value={id}>
            {label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
function Overlay({
  mobile,
  title,
  close,
  children,
}: {
  mobile: boolean
  title: string
  close: () => void
  children: ReactNode
}) {
  return mobile ? (
    <BottomSheet open title={title} onClose={close}>
      {children}
    </BottomSheet>
  ) : (
    <Sheet
      open
      onOpenChange={(v) => {
        if (!v) close()
      }}
    >
      <SheetContent aria-describedby={undefined} className="gap-0">
        <SheetTitle className="border-b border-line-light p-4">{title}</SheetTitle>
        <div className="overflow-y-auto">{children}</div>
      </SheetContent>
    </Sheet>
  )
}

function ListRow({
  point,
  selected,
  select,
}: {
  point: Point
  selected?: string
  select: (id: string) => void
}) {
  return (
    <button
      data-point={point.id}
      aria-pressed={point.id === selected}
      onClick={() => select(point.id)}
      className="flex min-h-[54px] w-full items-center gap-2 rounded-sm px-3 text-left hover:bg-hover-soft aria-pressed:bg-sea-subtle focus-ring"
    >
      <span className="min-w-0 flex-1 break-all font-medium">{nodeName(point.name)}</span>
      <StateBadge status={classify(point)} />
      <span className="text-small text-ink-soft">
        {classify(point) === "unseen" ? "—" : percent(point.mastery)}
      </span>
      <ChevronRight className="size-4" />
    </button>
  )
}
function StagePicker({ nodes, select }: { nodes: Point[]; select: (id: string) => void }) {
  const [q, setQ] = useState("")
  const [filter, setFilter] = useState<Filter>("all")
  const results = nodes.filter(
    (n) =>
      n.name.toLowerCase().includes(q.trim().toLowerCase()) && (filter === "all" || classify(n) === filter),
  )
  return (
    <div className="p-4 tabular-nums">
      <div className="mb-3 flex flex-wrap gap-2">
        <SearchInput placeholder="搜索本阶段" value={q} onChange={(e) => setQ(e.target.value)} />
        <StatusFilter value={filter} change={setFilter} />
      </div>
      {results.map((n) => (
        <ListRow key={n.id} point={n} select={select} />
      ))}
      {!results.length && (
        <Button
          variant="ghost"
          onClick={() => {
            setQ("")
            setFilter("all")
          }}
        >
          没有找到匹配的知识点 · 清空筛选
        </Button>
      )}
    </div>
  )
}

type Layout = ReturnType<typeof stageLayout>
const pitch = 88
function Tracks({
  d,
  columns,
  edges,
  selected,
  select,
  clear,
  more,
  scale,
  width,
}: {
  d: Diagnosis
  selected?: string
  select: (id: string) => void
  clear: () => void
  more: (n: number) => void
  scale: number
  width: number
} & Layout) {
  const focus = focusGraph(d.graph, selected)
  const step = Math.max(208, Math.floor(width / columns.length))
  const total = step * columns.length
  const height = Math.max(...columns.map((c) => c.shown.length)) * pitch + 110
  const positions = new Map<string, { x: number; y: number }>()
  columns.forEach((c, x) =>
    c.shown.forEach((n, y) => positions.set(n.id, { x: x * step + 20, y: 44 + y * pitch })),
  )
  const fade =
    "transition-[opacity,border-color,background-color] duration-[140ms] ease-out-snappy motion-reduce:transition-none"
  return (
    <div style={{ width: total * scale, height: height * scale }}>
      <div
        className="relative origin-top-left"
        style={{ width: total, height, transform: `scale(${scale})` }}
        onClick={(e) => {
          if (e.target === e.currentTarget) clear()
        }}
      >
        <svg className="pointer-events-none absolute inset-0" width={total} height={height} aria-hidden>
          {edges.map((edge) => {
            const a = positions.get(edge.source),
              b = positions.get(edge.target)
            if (!a || !b) return null
            const x = a.x + step - 40,
              y = a.y + 36,
              end = b.y + 36,
              m = (x + b.x) / 2,
              tone = focus.tone(edge)
            return (
              <g
                key={JSON.stringify([edge.source, edge.target])}
                className={fade + (selected && tone === "line" ? " opacity-25" : "")}
                stroke={`var(--${tone})`}
                strokeWidth={tone === "line" ? 1.5 : 2}
                fill="none"
              >
                <path d={`M${x},${y} C${m},${y} ${m},${end} ${b.x},${end} m-6,-4 l5,4 -5,4`} />
              </g>
            )
          })}
        </svg>
        {columns.map((col, i) => (
          <div
            className="pointer-events-none absolute top-0"
            key={col.number}
            style={{ left: i * step + 20, width: step - 40 }}
          >
            <h3 className="flex h-11 items-center justify-between text-small font-medium text-ink-soft">
              阶段 {col.number}
              <span className="text-caption">{col.all.length} 个</span>
            </h3>
            {col.shown.map((n) => (
              <button
                key={n.id}
                type="button"
                data-point={n.id}
                title={nodeName(n.name)}
                aria-pressed={selected === n.id}
                onClick={() => select(n.id)}
                className={`pointer-events-auto mb-4 flex h-[72px] w-full flex-col justify-center gap-1 rounded-md border bg-surface px-3 text-left hover:bg-hover-soft focus-ring ${fade} ${selected === n.id ? "border-sea ring-2 ring-sea/25" : "border-line"} ${focus.dim(n.id) ? "opacity-25" : ""}`}
              >
                <span className="block w-full truncate text-[14px] font-medium">{nodeName(n.name)}</span>
                <StateBadge status={classify(n)} />
              </button>
            ))}
            {col.all.length > 6 && (
              <Button
                className="pointer-events-auto w-full"
                size="sm"
                variant="ghost"
                onClick={() => more(col.number)}
              >
                查看全部 {col.all.length} 个
              </Button>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}

// Template D canvas with a template C detail column.
export function KnowledgeMapView({ d, tags }: { d: Diagnosis; tags: TagStats[] }) {
  const { tinaOpen } = useUI()
  const width = useWidth()
  const mode = detailMode(width, tinaOpen)
  const mobile = mode === "bottom"
  const [full, setFull] = useState(false)
  const [q, setQ] = useState("")
  const [filter, setFilter] = useState<Filter>("all")
  const [page, setPage] = useState<number>()
  const [more, setMore] = useState<number>()
  const [cleared, setCleared] = useState(false)
  const [zoom, setZoom] = useState(1)
  const [space, setSpace] = useState(0)
  const area = useRef<HTMLDivElement>(null)
  const pinch = useRef<{ distance: number; zoom: number } | undefined>(undefined)
  const requested = d.params.get("node") || undefined
  const list = d.fallback || d.params.get("view") === "list" || (mobile && d.params.get("view") !== "map")
  const preferred = [
    requested,
    d.graph.next_nodes?.[0]?.id,
    d.summary?.last_active_node,
    d.graph.nodes.find((n) => classify(n) !== "unseen")?.id,
  ].find((id) => id && d.graph.nodes.some((n) => n.id === id))
  const active = requested || (!cleared && mode === "rail" ? preferred : undefined)
  const { columns, edges } = stageLayout(d.graph, d.onlyVisited, q, filter, active)
  const index = columns.findIndex((c) => c.all.some((n) => n.id === active))
  const point = columns[index]?.all.find((n) => n.id === active)
  const count = mobile
    ? columns.length
    : Math.min(width >= 1440 ? 5 : width >= 1200 ? 4 : 3, Math.max(2, Math.floor(space / 208)))
  const start = mobile ? 0 : Math.max(0, Math.min(page ?? Math.max(0, index - 1), columns.length - count))
  const visible = columns.slice(start, start + count)
  const overflow = columns.find((c) => c.number === more)
  const scale = mobile ? zoom : 1
  useEffect(() => {
    if (!area.current) return
    const target = area.current
    const measure = () => setSpace(target.clientWidth)
    measure()
    if (typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(measure)
    observer.observe(target)
    return () => observer.disconnect()
  }, [d.graphLoading])
  function clear() {
    setCleared(true)
    if (requested) d.change({ node: undefined })
  }
  function select(id: string) {
    setMore(undefined)
    setCleared(false)
    setPage(undefined)
    const hidden = !columns.some((c) => c.all.some((n) => n.id === id))
    if (hidden) {
      setQ("")
      setFilter("all")
    }
    d.change({ node: id, ...(hidden ? { onlyVisited: undefined } : {}) })
  }
  useEffect(() => {
    const escape = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || more || e.defaultPrevented || (mode !== "rail" && point)) return
      if (point) clear()
      else setFull(false)
    }
    window.addEventListener("keydown", escape)
    return () => window.removeEventListener("keydown", escape)
  })
  useEffect(() => {
    if (!requested || !point || !area.current) return
    const target = Array.from(area.current.querySelectorAll<HTMLElement>("[data-point]")).find(
      (el) => el.dataset.point === requested,
    )
    target?.scrollIntoView?.({ block: "nearest", inline: "nearest" })
    if (mode === "rail") target?.focus({ preventScroll: true })
  }, [requested, point, mode, list, d.graphLoading])
  const changeScale = (value: number) => setZoom(Math.max(1, Math.min(2, value)))
  function distance(e: TouchEvent) {
    const [a, b] = Array.from(e.touches)
    return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)
  }
  if (d.graphLoading)
    return (
      <div className="flex items-center justify-center gap-2 py-16">
        <Spinner />
        正在读取知识地图…
      </div>
    )
  const body = point && (
    <NodeDetailPanel
      key={point.id}
      point={point}
      stage={columns[index].number}
      d={d}
      tags={tags}
      select={select}
      onAsk={() => {
        setFull(false)
        if (mode !== "rail" || width < 1440) clear()
      }}
    />
  )
  const emptyVisited = d.onlyVisited && !d.graph.nodes.some((n) => classify(n) !== "unseen")
  return (
    <div
      className={`flex min-h-0 flex-1 flex-col bg-surface text-[14px] tabular-nums ${full ? "fixed inset-0 z-50" : ""}`}
    >
      <div className="flex flex-wrap items-center gap-2 border-b border-line-light px-4 py-2">
        <SegmentedTabs
          className="max-md:[&_button]:min-h-11"
          tabs={[
            { label: mobile ? "查看全图" : "先修图", value: "map", disabled: d.fallback },
            { label: "列表", value: "list" },
          ]}
          value={list ? "list" : "map"}
          onChange={(view) => d.change({ view })}
        />
        <label className="flex min-h-11 items-center gap-2 px-1 text-small">
          <Switch
            checked={d.onlyVisited}
            onCheckedChange={(v) => {
              setPage(undefined)
              d.change({ onlyVisited: v ? "1" : undefined, node: undefined })
            }}
          />
          仅看已学
        </label>
        <SearchInput
          value={q}
          placeholder="搜索知识点…"
          aria-label="搜索知识点"
          onChange={(e) => {
            setQ(e.target.value)
            setPage(undefined)
          }}
        />
        <StatusFilter
          value={filter}
          change={(v) => {
            setFilter(v)
            setPage(undefined)
          }}
        />
        <Button
          className="ml-auto"
          size="icon"
          variant="ghost"
          aria-label={full ? "退出全屏" : "全屏"}
          onClick={() => setFull(!full)}
        >
          {full ? <Minimize2 /> : <Maximize2 />}
        </Button>
      </div>
      {d.missing && (
        <p className="px-4 py-2 text-small text-ink-soft">完整图谱即将上线，当前展示诊断列表与局部先修链</p>
      )}
      {d.graphError && (
        <div className="px-4 text-small">
          图谱暂时无法更新，显示已有结果{" "}
          <Button variant="ghost" size="sm" onClick={d.refresh}>
            重试
          </Button>
        </div>
      )}
      <div className="flex min-h-0 flex-1">
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex flex-wrap items-center gap-2 px-4 py-2 text-caption text-ink-soft">
            <span>按先修依赖分层，非教材章节</span>
            {d.related
              .filter((s) => s.domain === d.domain)
              .map((s) => (
                <span key={s.domain}>
                  已接触 {s.visited_count} / {s.node_count}
                </span>
              ))}
            {!list && columns.length > 0 && !mobile && (
              <div className="ml-auto flex items-center gap-1">
                <Button
                  size="icon-sm"
                  variant="ghost"
                  disabled={!start}
                  aria-label="上一组阶段"
                  onClick={() => {
                    clear()
                    setPage(Math.max(0, start - count))
                  }}
                >
                  <ChevronLeft />
                </Button>
                阶段 {visible[0].number}–{visible[visible.length - 1].number} /{" "}
                {columns[columns.length - 1].number}
                <Button
                  size="icon-sm"
                  variant="ghost"
                  disabled={start + count >= columns.length}
                  aria-label="下一组阶段"
                  onClick={() => {
                    clear()
                    setPage(start + count)
                  }}
                >
                  <ChevronRight />
                </Button>
              </div>
            )}
            {mobile && !list && (
              <>
                <Button size="icon" variant="ghost" aria-label="缩小" onClick={() => changeScale(zoom - 0.2)}>
                  <Minus />
                </Button>
                {percent(scale)}
                <Button size="icon" variant="ghost" aria-label="放大" onClick={() => changeScale(zoom + 0.2)}>
                  <Plus />
                </Button>
              </>
            )}
          </div>
          <div
            ref={area}
            className={`min-h-0 flex-1 overflow-auto overscroll-contain ${!list && mobile ? "touch-pan-x touch-pan-y" : ""}`}
            onClick={(e) => {
              if (e.currentTarget === e.target) clear()
            }}
            onTouchStart={(e) => {
              if (!list && mobile && e.touches.length === 2) pinch.current = { distance: distance(e), zoom }
            }}
            onTouchMove={(e) => {
              if (pinch.current && e.touches.length === 2)
                changeScale((pinch.current.zoom * distance(e)) / pinch.current.distance)
            }}
            onTouchEnd={() => {
              pinch.current = undefined
            }}
            onKeyDown={(e) => {
              const id = (e.target as HTMLElement).dataset.point
              if (!id || !e.key.startsWith("Arrow")) return
              const cols = list ? columns.map((c) => c.all) : columns.map((c) => c.shown)
              const x = cols.findIndex((c) => c.some((n) => n.id === id))
              if (x < 0) return
              const y = cols[x].findIndex((n) => n.id === id)
              const right = e.key === "ArrowRight",
                down = e.key === "ArrowDown"
              const col = cols[x + (right ? 1 : e.key === "ArrowLeft" ? -1 : 0)]
              const next =
                col?.[Math.min(y, col.length - 1) + (down ? 1 : e.key === "ArrowUp" ? -1 : 0)] ??
                (down ? cols[x + 1]?.[0] : e.key === "ArrowUp" ? cols[x - 1]?.at(-1) : undefined)
              if (next) {
                e.preventDefault()
                select(next.id)
              }
            }}
          >
            {!columns.length ? (
              <div className="space-y-3 py-16 text-center">
                <p>{emptyVisited ? "当前学科还没有已接触的知识点" : "没有找到匹配的知识点"}</p>
                <Button
                  variant="secondary"
                  onClick={() => {
                    setQ("")
                    setFilter("all")
                    d.change({ onlyVisited: undefined, node: undefined })
                  }}
                >
                  {emptyVisited ? "显示全部节点" : "清空筛选"}
                </Button>
              </div>
            ) : list ? (
              columns.map((c) => (
                <section className="px-4" key={c.number}>
                  <h3 className="py-3 font-semibold">阶段 {c.number}</h3>
                  <div className="divide-y divide-line-light">
                    {c.all.map((n) => (
                      <ListRow key={n.id} point={n} selected={point?.id} select={select} />
                    ))}
                  </div>
                </section>
              ))
            ) : (
              <Tracks
                d={d}
                columns={visible}
                edges={edges}
                width={space}
                selected={point?.id}
                select={select}
                clear={clear}
                more={setMore}
                scale={scale}
              />
            )}
          </div>
          {!list && (
            <div className="flex flex-wrap gap-2 border-t border-line-light p-3">
              {(Object.keys(labels) as Status[]).map((status) => (
                <StateBadge status={status} key={status} />
              ))}
            </div>
          )}
        </div>
        {mode === "rail" ? (
          <aside
            className={
              "shrink-0 overflow-y-auto border-l border-line-light " +
              (tinaOpen || width < 1440 ? "w-[300px]" : "w-[320px]")
            }
          >
            <div className="flex h-11 items-center justify-between border-b border-line-light px-4 font-medium">
              节点详情
              {point && (
                <Button size="icon-sm" variant="ghost" aria-label="关闭节点详情" onClick={clear}>
                  <X />
                </Button>
              )}
            </div>
            {body || <p className="p-4 text-ink-soft">选择知识点查看判断依据。</p>}
          </aside>
        ) : (
          body && (
            <Overlay mobile={mobile} title="节点详情" close={clear}>
              {body}
            </Overlay>
          )
        )}
        {overflow && (
          <Overlay mobile={mobile} title={"阶段 " + more} close={() => setMore(undefined)}>
            <StagePicker nodes={overflow.all} select={select} />
          </Overlay>
        )}
      </div>
    </div>
  )
}
