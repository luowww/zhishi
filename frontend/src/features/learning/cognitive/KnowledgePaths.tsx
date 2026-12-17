import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from "react"
import { ArrowLeft, ArrowRight, Check, ChevronRight, Flag } from "lucide-react"
import { cn } from "@/lib/utils"
import { classify, labels, nodeName, percent, type Edge, type Point, type Status } from "./types"
import { layoutFocusTree } from "./focusLayout"
import {
  MAP_DURATION_MS,
  MAP_EASE_CSS,
  edgePath,
  nodePose,
  useMapMotion,
  type MapOverflowTarget,
  type MapPoint,
  type StageWindow,
} from "./mapMotion"
import type { stageLayout } from "./stageLayout"

export type Layout = ReturnType<typeof stageLayout>
export type StageColumn = Layout["columns"][number]

/** 纤细流线燕尾箭头（复用原 Web GraphArrowMarkers 几何，配色收敛至雾感学术令牌）。 */
const SLEEK_ARROW_PATH = "M 1.4 1.6 L 10.6 5 L 1.4 8.4 C 3.4 6.3 3.4 3.7 1.4 1.6 Z"
const ARROW_PRIMARY_FORWARD = 7.6
const ARROW_SECONDARY_FORWARD = 6.5

const TRACK_TRANSITION = `transform ${MAP_DURATION_MS}ms ${MAP_EASE_CSS}`
const NODE_FADE = "opacity 200ms ease-out, filter 200ms ease-out"
const EDGE_STYLE_TRANSITION = "stroke 240ms ease-out, stroke-width 240ms ease-out, opacity 240ms ease-out"

/** 极简几何感叹号（对齐原 Web BangIcon，克制不喧宾夺主）。 */
function BangIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" className={className}>
      <path d="M8 3.6v5.2" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" />
      <circle cx="8" cy="12" r="1.2" fill="currentColor" />
    </svg>
  )
}

function MapArrowMarkers({ inId, weakId, outId }: { inId: string; weakId: string; outId: string }) {
  return (
    <defs>
      <marker id={inId} viewBox="0 0 12 10" markerWidth={11} markerHeight={9.2} refX="3.0" refY="5" orient="auto" markerUnits="userSpaceOnUse">
        <path d={SLEEK_ARROW_PATH} strokeWidth="0.9" strokeLinejoin="round" strokeDasharray="none" className="fill-sea stroke-sea" />
      </marker>
      <marker id={weakId} viewBox="0 0 12 10" markerWidth={11} markerHeight={9.2} refX="3.0" refY="5" orient="auto" markerUnits="userSpaceOnUse">
        <path d={SLEEK_ARROW_PATH} strokeWidth="0.9" strokeLinejoin="round" strokeDasharray="none" className="fill-ember stroke-ember" />
      </marker>
      <marker id={outId} viewBox="0 0 12 10" markerWidth={9.5} markerHeight={8} refX="3.0" refY="5" orient="auto" markerUnits="userSpaceOnUse">
        <path d={SLEEK_ARROW_PATH} strokeWidth="0.85" strokeLinejoin="round" strokeDasharray="none" className="fill-sea/70 stroke-sea/70" />
      </marker>
    </defs>
  )
}

function LegendArrow({ kind }: { kind: "in" | "weak" | "out" }) {
  const strokeClass = kind === "in" ? "stroke-sea" : kind === "weak" ? "stroke-ember" : "stroke-sea/70"
  const fillClass = kind === "in" ? "fill-sea" : kind === "weak" ? "fill-ember" : "fill-sea/70"
  return (
    <svg viewBox="0 0 22 10" className="h-2.5 w-5 shrink-0" fill="none" aria-hidden="true">
      <path
        d="M 1 5 H 14.5"
        strokeWidth={kind === "out" ? 1.7 : 2.1}
        strokeLinecap="round"
        strokeDasharray={kind === "weak" ? "3.5 2.5" : undefined}
        className={strokeClass}
      />
      <path d="M 13.5 1.8 L 21 5 L 13.5 8.2 C 15.1 6.3 15.1 3.7 13.5 1.8 Z" className={fillClass} />
    </svg>
  )
}

/** 雾感学术 3 档节点色系（主色 sea / 暖赭 ember / 虚线灰），杜绝五色彩虹信号灯。 */
export function StatusDot({ status, size = "sm" }: { status: Status; size?: "sm" | "md" }) {
  const dim = size === "md" ? "size-4" : "size-3"
  return (
    <span
      aria-hidden="true"
      className={cn(
        "grid shrink-0 place-items-center rounded-full bg-surface",
        dim,
        status === "mastered" && "border border-sea/45 bg-sea-subtle text-sea",
        status === "risk" && "border border-ember bg-ember-subtle text-ember",
        status === "familiar" && "border border-ember/60 bg-surface text-ember/85",
        status === "verify" && "border border-dashed border-sea/65 bg-surface text-sea",
        status === "unseen" && "border border-dashed border-ink-disabled/60 bg-surface text-ink-disabled",
      )}
    >
      {status === "mastered" ? (
        <Check className="size-2.5" strokeWidth={2.8} />
      ) : status === "risk" || status === "familiar" ? (
        <BangIcon className="size-2.5" />
      ) : status === "verify" ? (
        <span className="size-1 rounded-full bg-sea" />
      ) : null}
    </span>
  )
}

export function MapLegendItems() {
  return (
    <>
      <span className="inline-flex items-center gap-1.5">
        <StatusDot status="mastered" />
        已掌握
      </span>
      <span className="inline-flex items-center gap-1.5">
        <StatusDot status="risk" />
        存在风险
      </span>
      <span className="inline-flex items-center gap-1.5">
        <StatusDot status="familiar" />
        表面熟悉
      </span>
      <span className="inline-flex items-center gap-1.5">
        <StatusDot status="verify" />
        仍需验证
      </span>
      <span className="inline-flex items-center gap-1.5">
        <StatusDot status="unseen" />
        未开始
      </span>
      <span className="inline-flex items-center gap-1.5">
        <span className="rounded-full border border-sea/30 bg-sea-subtle px-1.5 py-px text-[10px] font-medium text-sea">
          下一步
        </span>
        建议起点
      </span>
      <span className="inline-flex items-center gap-1.5">
        <LegendArrow kind="in" />
        前置
      </span>
      <span className="inline-flex items-center gap-1.5">
        <LegendArrow kind="weak" />
        前置待巩固
      </span>
      <span className="inline-flex items-center gap-1.5">
        <LegendArrow kind="out" />
        后续
      </span>
    </>
  )
}

function stageKind(column: StageColumn, heroId?: string) {
  const mastered = column.all.filter((n) => classify(n) === "mastered").length
  const touched = column.all.some((n) => classify(n) !== "unseen")
  if (heroId && column.all.some((n) => n.id === heroId)) return "current" as const
  if (column.all.length > 0 && mastered === column.all.length) return "done" as const
  if (touched) return "partial" as const
  return "todo" as const
}

/** 轻量无框阶段进度轴（还原原 Web StageRail，去圆角灰盒，以 1px 发丝线贴边）。 */
export function StageRail({
  columns,
  window: stageWindow,
  activeIndex,
  heroId,
  onStageChange,
}: {
  columns: StageColumn[]
  window: StageWindow
  activeIndex: number
  heroId?: string
  onStageChange: (index: number) => void
}) {
  const scrollerRef = useRef<HTMLDivElement>(null)
  const [overflow, setOverflow] = useState({ left: false, right: false })
  const kinds = columns.map((col) => stageKind(col, heroId))

  useEffect(() => {
    const element = scrollerRef.current
    if (!element) return
    const update = () => {
      setOverflow({
        left: element.scrollLeft > 4,
        right: element.scrollLeft + element.clientWidth < element.scrollWidth - 4,
      })
    }
    update()
    element.addEventListener("scroll", update, { passive: true })
    if (typeof ResizeObserver === "undefined") return () => element.removeEventListener("scroll", update)
    const observer = new ResizeObserver(update)
    observer.observe(element)
    return () => {
      element.removeEventListener("scroll", update)
      observer.disconnect()
    }
  }, [columns.length])

  useEffect(() => {
    const element = scrollerRef.current
    if (!element || typeof element.scrollTo !== "function") return
    const first = element.querySelector<HTMLElement>(`[data-stage="${stageWindow.start}"]`)
    const last = element.querySelector<HTMLElement>(`[data-stage="${stageWindow.end}"]`)
    if (!first || !last) return
    const span = last.offsetLeft + last.offsetWidth - first.offsetLeft
    element.scrollTo({
      left: Math.max(0, first.offsetLeft - (element.clientWidth - span) / 2),
      behavior: "smooth",
    })
  }, [stageWindow.start, stageWindow.end])

  if (!columns.length) return null
  const canPrev = activeIndex > 0
  const canNext = activeIndex < columns.length - 1

  return (
    <nav
      aria-label="先修阶段"
      className="flex shrink-0 items-center gap-1 border-b border-line-light bg-surface px-2 py-1 md:px-4"
    >
      {columns.length > 1 && (
        <button
          type="button"
          aria-label="查看前一阶段"
          disabled={!canPrev}
          onClick={() => onStageChange(Math.max(0, activeIndex - 1))}
          className="group hidden h-8 w-8 shrink-0 items-center justify-center rounded-full text-ink-soft transition-colors can-hover:hover:bg-hover-soft can-hover:hover:text-ink focus-ring disabled:pointer-events-none disabled:opacity-30 md:inline-flex"
        >
          <ArrowLeft className="size-3.5" aria-hidden="true" />
        </button>
      )}
      <div className="relative min-w-0 flex-1">
        <div
          ref={scrollerRef}
          className="flex overflow-x-auto overscroll-x-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {columns.map((column, index) => {
            const kind = kinds[index]
            const mastered = column.all.filter((n) => classify(n) === "mastered").length
            const inWindow = index >= stageWindow.start && index <= stageWindow.end
            const windowStart = index === stageWindow.start
            const windowEnd = index === stageWindow.end
            const active = index === activeIndex
            const prevDone = index > 0 && kinds[index - 1] === "done"
            const subtitle =
              kind === "current"
                ? "下一步在这"
                : kind === "done"
                  ? `${column.all.length}/${column.all.length} 已掌握`
                  : kind === "partial"
                    ? `${mastered}/${column.all.length} 已掌握`
                    : `${column.all.length} 个未开始`
            return (
              <button
                key={column.number}
                type="button"
                data-stage={index}
                aria-label={`阶段 ${column.number}，${subtitle}`}
                aria-current={active ? "step" : undefined}
                onClick={() => onStageChange(index)}
                className={cn(
                  "relative flex min-w-[78px] flex-1 shrink-0 basis-0 flex-col items-center gap-0.5 px-1.5 py-1.5 text-center transition-colors duration-[140ms] ease-out-snappy focus-ring sm:min-w-[104px]",
                  inWindow && "bg-paper-2/55",
                  windowStart && "rounded-l-lg",
                  windowEnd && "rounded-r-lg",
                  !inWindow && "can-hover:hover:bg-hover-soft",
                )}
              >
                {index > 0 && (
                  <span
                    aria-hidden="true"
                    className={cn(
                      "absolute right-1/2 top-[15px] h-[1.5px] w-full",
                      prevDone ? "bg-sea" : "bg-line-strong",
                    )}
                  />
                )}
                <span
                  className={cn(
                    "relative z-[1] flex size-[20px] items-center justify-center rounded-full bg-surface transition-shadow duration-[140ms]",
                    kind === "done" && "bg-sea text-action-foreground",
                    (kind === "current" || active) &&
                      kind !== "done" &&
                      "border-2 border-sea ring-4 ring-sea/15",
                    kind === "partial" && !active && "border-[1.5px] border-sea/45",
                    kind === "todo" && !active && "border-[1.5px] border-dashed border-ink-disabled/60",
                  )}
                >
                  {kind === "done" ? (
                    <Check className="size-3" strokeWidth={3} aria-hidden="true" />
                  ) : kind === "current" || active ? (
                    <span className="size-[7px] rounded-full bg-sea" />
                  ) : kind === "partial" ? (
                    <span className="size-[5px] rounded-full bg-sea/45" />
                  ) : null}
                </span>
                <span
                  className={cn(
                    "whitespace-nowrap text-[12px] leading-tight",
                    active || kind === "current"
                      ? "font-semibold text-sea"
                      : kind === "todo"
                        ? "text-ink-disabled"
                        : "font-medium text-ink-soft",
                  )}
                >
                  阶段 {column.number}
                </span>
                <span
                  className={cn(
                    "whitespace-nowrap text-[10.5px] leading-tight tabular-nums",
                    kind === "current" ? "text-sea" : "text-ink-disabled",
                  )}
                >
                  {subtitle}
                </span>
              </button>
            )
          })}
        </div>
        {overflow.left && (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 left-0 w-5 bg-gradient-to-r from-surface to-transparent"
          />
        )}
        {overflow.right && (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 right-0 w-5 bg-gradient-to-l from-surface to-transparent"
          />
        )}
      </div>
      {columns.length > 1 && (
        <button
          type="button"
          aria-label="查看后一阶段"
          disabled={!canNext}
          onClick={() => onStageChange(Math.min(columns.length - 1, activeIndex + 1))}
          className="group hidden h-8 w-8 shrink-0 items-center justify-center rounded-full text-ink-soft transition-colors can-hover:hover:bg-hover-soft can-hover:hover:text-ink focus-ring disabled:pointer-events-none disabled:opacity-30 md:inline-flex"
        >
          <ArrowRight className="size-3.5" aria-hidden="true" />
        </button>
      )}
    </nav>
  )
}

const PAD_X = 16
const COMPACT_PAD_X = 10
const HEAD_H = 34
const COMPACT_HEAD_H = 30
const NODE_W = 118
const COMPACT_NODE_W = 94
const SLOT = 114
const COMPACT_SLOT = 100
const NODE_BELOW = 88
const COMPACT_NODE_BELOW = 76
const BOTTOM_PAD = 12
const OVERFLOW_ZONE = 36

export const rowHeight = SLOT

const shortHeroLabels: Record<Status, string> = {
  mastered: "已掌握",
  familiar: "表面熟悉",
  risk: "风险",
  verify: "待验证",
  unseen: "未开始",
}

type EdgeKind = "in" | "weak" | "out" | "dim" | "plain"

function edgeKey(edge: Edge) {
  return `${edge.source}->${edge.target}`
}

/**
 * 无框 L1 焦点先修画布（桌面 + 手机统一几何与动效）：
 * - 按画布实测宽度整列排布，绝不半截露出右侧节点；
 * - 点击节点平滑聚焦居中，非直接关联节点退隐至 38%；
 * - 连线从圆周到圆周带燕尾箭头，跨列自动拱弧避让中间节点。
 */
export function StageCanvas({
  columns,
  edges,
  window: stageWindow,
  activeIndex,
  selectedId,
  heroId,
  compact,
  onSelect,
  onStageChange,
  onOpenStage,
}: {
  columns: StageColumn[]
  edges: Edge[]
  window: StageWindow
  activeIndex: number
  selectedId?: string
  heroId?: string
  compact: boolean
  onSelect: (id: string) => void
  onStageChange: (index: number) => void
  onOpenStage: (stageNumber: number) => void
}) {
  const hostRef = useRef<HTMLDivElement>(null)
  const swipeStartRef = useRef<{ x: number; y: number; pointerId: number } | null>(null)
  const lastWheelRef = useRef(0)
  const markerPrefix = useId().replace(/:/g, "")
  const [size, setSize] = useState({ width: 720, height: 420 })
  const [reducedMotion, setReducedMotion] = useState(false)

  useEffect(() => {
    const el = hostRef.current
    if (!el || typeof ResizeObserver === "undefined") return
    const update = () => setSize({ width: el.clientWidth, height: el.clientHeight })
    update()
    const observer = new ResizeObserver(update)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return
    const media = window.matchMedia("(prefers-reduced-motion: reduce)")
    const update = () => setReducedMotion(media.matches)
    update()
    media.addEventListener?.("change", update)
    return () => media.removeEventListener?.("change", update)
  }, [])

  const padX = compact ? COMPACT_PAD_X : PAD_X
  const headH = compact ? COMPACT_HEAD_H : HEAD_H
  const nodeWidth = compact ? COMPACT_NODE_W : NODE_W
  const slot = compact ? COMPACT_SLOT : SLOT
  const nodeBelow = compact ? COMPACT_NODE_BELOW : NODE_BELOW

  const visibleCount = Math.max(1, stageWindow.visibleCount || Math.min(columns.length, compact ? 2 : 4))
  const usableWidth = Math.max(240, size.width - padX * 2)
  const colWidth = Math.max(compact ? 108 : 144, usableWidth / visibleCount)
  const trackWidth = padX * 2 + Math.max(1, columns.length) * colWidth
  const offset = -stageWindow.start * colWidth

  const computed = useMemo(() => {
    const height = Math.max(size.height, compact ? 320 : 380)
    const hasOverflow = columns.some((c) => c.all.length > c.shown.length)
    const lo = headH + (compact ? 24 : 28)
    const hi = Math.max(lo + 40, height - nodeBelow - BOTTOM_PAD - (hasOverflow ? OVERFLOW_ZONE : 0))

    const yMap = layoutFocusTree({
      columns: columns.map((c) => c.shown.map((n) => n.id)),
      edges,
      focusId: selectedId ?? heroId ?? null,
      lo,
      hi,
      slot,
    })

    const related = new Set<string>()
    if (selectedId) {
      for (const edge of edges) {
        if (edge.source === selectedId) related.add(edge.target)
        if (edge.target === selectedId) related.add(edge.source)
      }
    }

    const colIndexById = new Map<string, number>()
    const points = new Map<string, MapPoint>()
    const statusById = new Map<string, Status>()
    const nodes: Array<{
      point: Point
      status: Status
      selected: boolean
      related: boolean
      hero: boolean
      dim: boolean
      x: number
      y: number
      r: number
    }> = []
    const overflows: MapOverflowTarget[] = []

    const columnMeta = columns.map((column, colIdx) => {
      const center = padX + colWidth * (colIdx + 0.5)
      let maxBottom = lo
      let hasSelected = false
      for (const point of column.shown) {
        const status = classify(point)
        const isSelected = point.id === selectedId
        if (isSelected) hasSelected = true
        const isRelated = related.has(point.id)
        const isHero = point.id === heroId
        const r = isSelected ? (compact ? 19 : 22) : compact ? 15 : 17
        const y = yMap.get(point.id) ?? (lo + hi) / 2
        colIndexById.set(point.id, colIdx)
        statusById.set(point.id, status)
        points.set(point.id, { x: center, y, r })
        nodes.push({
          point,
          status,
          selected: isSelected,
          related: isRelated,
          hero: isHero,
          dim: Boolean(selectedId && !isSelected && !isRelated),
          x: center,
          y,
          r,
        })
        maxBottom = Math.max(maxBottom, y + nodeBelow)
      }
      const hidden = column.all.length - column.shown.length
      if (hidden > 0) {
        overflows.push({
          stage: column.number,
          hidden,
          left: center - nodeWidth / 2,
          top: Math.min(height - 34, maxBottom + 4),
        })
      }
      return { column, colIdx, center, hasSelected }
    })

    const centerY = (lo + hi) / 2
    const layoutEdges = edges
      .filter((edge) => points.has(edge.source) && points.has(edge.target) && edge.source !== edge.target)
      .map((edge) => {
        const srcCol = colIndexById.get(edge.source) ?? 0
        const dstCol = colIndexById.get(edge.target) ?? 0
        const columnSpan = Math.abs(dstCol - srcCol)
        const srcY = points.get(edge.source)!.y
        const dstY = points.get(edge.target)!.y
        const arcDirection: -1 | 1 = (srcY + dstY) / 2 <= centerY ? -1 : 1
        let kind: EdgeKind = "plain"
        if (selectedId) {
          if (edge.target === selectedId) {
            const srcStatus = statusById.get(edge.source)
            kind = srcStatus === "mastered" ? "in" : "weak"
          } else if (edge.source === selectedId) {
            kind = "out"
          } else {
            kind = "dim"
          }
        }
        return { edge, kind, columnSpan, arcDirection }
      })
      // 活跃连线排在后面，确保压在淡化连线之上
      .sort((a, b) => {
        const rank: Record<EdgeKind, number> = { dim: 0, plain: 1, out: 2, in: 3, weak: 4 }
        return rank[a.kind] - rank[b.kind]
      })

    return { height, columnMeta, nodes, points, overflows, layoutEdges }
  }, [columns, edges, size.height, compact, headH, nodeBelow, slot, padX, colWidth, nodeWidth, selectedId, heroId])

  const motion = useMapMotion(computed.points, computed.overflows, reducedMotion)
  const canPrev = stageWindow.start > 0
  const canNext = stageWindow.end < columns.length - 1

  const handlePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest("button")) return
    swipeStartRef.current = { x: e.clientX, y: e.clientY, pointerId: e.pointerId }
  }
  const handlePointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    const start = swipeStartRef.current
    swipeStartRef.current = null
    if (!start || start.pointerId !== e.pointerId) return
    const dx = e.clientX - start.x
    const dy = e.clientY - start.y
    if (Math.abs(dx) < 42 || Math.abs(dx) < Math.abs(dy) * 1.2) return
    if (dx < 0 && activeIndex < columns.length - 1) onStageChange(activeIndex + 1)
    else if (dx > 0 && activeIndex > 0) onStageChange(activeIndex - 1)
  }
  const handleWheel = (e: ReactWheelEvent<HTMLDivElement>) => {
    if (Math.abs(e.deltaX) < 18 || Math.abs(e.deltaX) < Math.abs(e.deltaY)) return
    const now = Date.now()
    if (now - lastWheelRef.current < 260) return
    lastWheelRef.current = now
    if (e.deltaX > 0 && activeIndex < columns.length - 1) onStageChange(activeIndex + 1)
    else if (e.deltaX < 0 && activeIndex > 0) onStageChange(activeIndex - 1)
  }

  const arrowInId = `${markerPrefix}-in`
  const arrowWeakId = `${markerPrefix}-weak`
  const arrowOutId = `${markerPrefix}-out`

  return (
    <div
      ref={hostRef}
      role="region"
      aria-label="知识点先修关系"
      onPointerDown={handlePointerDown}
      onPointerUp={handlePointerUp}
      onPointerCancel={() => {
        swipeStartRef.current = null
      }}
      onWheel={handleWheel}
      className="relative min-h-0 flex-1 touch-pan-y overflow-hidden bg-surface bg-[radial-gradient(circle_at_1px_1px,var(--line)_1px,transparent_0)] bg-[length:24px_24px]"
    >
      <div
        className="absolute inset-y-0 will-change-transform motion-reduce:!transition-none"
        style={{
          width: trackWidth,
          transform: `translate3d(${offset}px, 0, 0)`,
          transition: TRACK_TRANSITION,
        }}
      >
        {/* 选中阶段列的极淡底色（无粗边框，贴合 Codex 无框纸面） */}
        {computed.columnMeta.map(({ column, center, hasSelected }) => (
          <span
            key={`band-${column.number}`}
            aria-hidden="true"
            className={cn(
              "pointer-events-none absolute inset-y-2 rounded-xl transition-colors duration-200",
              hasSelected ? "bg-sea/[0.04]" : "bg-transparent",
            )}
            style={{ left: center - colWidth / 2 + 4, width: colWidth - 8 }}
          />
        ))}

        {/* 同步坐标的先修连线 + 燕尾箭头 */}
        <svg
          className="pointer-events-none absolute left-0 top-0 overflow-visible"
          width={trackWidth}
          height={computed.height}
          aria-hidden="true"
        >
          <MapArrowMarkers inId={arrowInId} weakId={arrowWeakId} outId={arrowOutId} />
          {computed.layoutEdges.map((item) => {
            const source = motion.points.get(item.edge.source)
            const target = motion.points.get(item.edge.target)
            if (!source || !target) return null
            const markerEnd =
              item.kind === "in"
                ? `url(#${arrowInId})`
                : item.kind === "weak"
                  ? `url(#${arrowWeakId})`
                  : item.kind === "out"
                    ? `url(#${arrowOutId})`
                    : undefined
            const startPadding = item.kind === "out" ? 6 : 3
            const endPadding =
              item.kind === "in" || item.kind === "weak"
                ? Math.round(7.5 + ARROW_PRIMARY_FORWARD)
                : item.kind === "out"
                  ? Math.round(3.5 + ARROW_SECONDARY_FORWARD)
                  : 3
            return (
              <path
                key={edgeKey(item.edge)}
                d={edgePath(source, target, {
                  columnSpan: item.columnSpan,
                  arcDirection: item.arcDirection,
                  startPadding,
                  endPadding,
                })}
                fill="none"
                strokeLinecap="round"
                markerEnd={markerEnd}
                style={{ transition: EDGE_STYLE_TRANSITION }}
                className={cn(
                  "motion-reduce:!transition-none",
                  item.kind === "in" && "stroke-sea",
                  item.kind === "weak" && "stroke-ember",
                  item.kind === "out" && "stroke-sea/70",
                  item.kind === "dim" && "stroke-ink-disabled/20",
                  item.kind === "plain" && "stroke-ink-disabled/35",
                )}
                strokeWidth={
                  item.kind === "in" || item.kind === "weak"
                    ? 2.2
                    : item.kind === "out"
                      ? 1.8
                      : item.kind === "dim"
                        ? 1
                        : 1.2
                }
                strokeDasharray={item.kind === "weak" ? "5 4" : undefined}
              />
            )
          })}
        </svg>

        {/* 阶段列标题 */}
        {computed.columnMeta.map(({ column, center, hasSelected }) => (
          <span
            key={`col-${column.number}`}
            className={cn(
              "pointer-events-none absolute top-2.5 -translate-x-1/2 text-center text-[11px] tracking-wide transition-colors",
              compact ? "w-[88px]" : "w-[116px]",
              hasSelected ? "font-semibold text-sea" : "text-ink-disabled",
            )}
            style={{ left: center }}
          >
            阶段 {column.number}
          </span>
        ))}

        {/* 雾感学术 3 档克制节点 */}
        {computed.nodes.map((item) => {
          const point = motion.points.get(item.point.id)
          const pose = point ? nodePose(point, nodeWidth) : { left: item.x - nodeWidth / 2, top: item.y - item.r }
          const radius = point?.r ?? item.r
          const entered = motion.enteredIds.has(item.point.id)
          const iconClass = item.selected ? "size-[18px]" : compact ? "size-3.5" : "size-4"
          const status = item.status

          return (
            <button
              key={item.point.id}
              type="button"
              data-point={item.point.id}
              aria-label={nodeName(item.point.name)}
              aria-pressed={item.selected}
              title={nodeName(item.point.name)}
              onClick={() => onSelect(item.point.id)}
              className={cn(
                "group absolute flex flex-col items-center rounded-xl px-1 pb-1 text-center will-change-transform focus-ring motion-reduce:!transition-none",
                compact ? "w-[94px] gap-1" : "w-[118px] gap-1.5",
                !entered && "opacity-0",
                entered &&
                  item.dim &&
                  "opacity-[0.38] saturate-50 can-hover:hover:opacity-100 can-hover:hover:saturate-100 focus-visible:opacity-100 focus-visible:saturate-100",
              )}
              style={{
                left: 0,
                top: 0,
                transform: `translate3d(${pose.left}px, ${pose.top}px, 0)`,
                transition: NODE_FADE,
              }}
            >
              <span
                className={cn(
                  "relative grid shrink-0 place-items-center rounded-full bg-surface transition-transform duration-[140ms] ease-out-snappy can-hover:group-hover:scale-105 group-active:scale-[0.96] motion-reduce:transition-none",
                  item.selected
                    ? cn(
                        "ring-2 ring-sea/35 ring-offset-2 ring-offset-surface",
                        status === "mastered" && "border-2 border-sea bg-sea text-action-foreground",
                        status === "risk" && "border-2 border-ember bg-ember-subtle text-ember",
                        status === "familiar" && "border-2 border-ember/75 bg-surface text-ember",
                        status === "verify" && "border-2 border-sea bg-sea-subtle text-sea",
                        status === "unseen" && "border-2 border-sea bg-sea-subtle text-sea",
                      )
                    : cn(
                        status === "mastered" && "border-[1.5px] border-sea/45 bg-sea-subtle text-sea",
                        status === "risk" && "border-[1.5px] border-ember bg-ember-subtle text-ember",
                        status === "familiar" && "border-[1.5px] border-ember/55 bg-surface text-ember/85",
                        status === "verify" && "border-[1.5px] border-dashed border-sea/60 bg-surface text-sea",
                        status === "unseen" && "border-[1.5px] border-dashed border-ink-disabled/55 bg-surface text-ink-disabled",
                      ),
                )}
                style={{ width: radius * 2, height: radius * 2 }}
              >
                {item.hero && (item.selected || status !== "mastered") ? (
                  <Flag className={iconClass} aria-hidden="true" />
                ) : status === "mastered" ? (
                  <Check className={iconClass} strokeWidth={2.5} aria-hidden="true" />
                ) : status === "risk" || status === "familiar" ? (
                  <BangIcon className={iconClass} />
                ) : status === "verify" ? (
                  <span className="size-2 rounded-full bg-sea" aria-hidden="true" />
                ) : null}
              </span>

              <span
                className={cn(
                  "line-clamp-2 break-all leading-snug",
                  compact ? "max-w-[88px] text-[11.5px]" : "max-w-[112px] text-[12.5px]",
                  item.selected
                    ? "font-semibold text-ink"
                    : item.related
                      ? "font-medium text-ink"
                      : status === "unseen"
                        ? "text-ink-soft"
                        : "text-ink",
                )}
              >
                {nodeName(item.point.name)}
              </span>

              <span
                className={cn(
                  "flex max-w-full shrink-0 items-center justify-center gap-1 whitespace-nowrap tabular-nums",
                  compact ? "text-[10.5px]" : "text-[11px]",
                  status === "risk" ? "text-ember" : "text-ink-disabled",
                )}
              >
                {item.hero && (
                  <span
                    className={cn(
                      "rounded-full px-1.5 py-px text-[9.5px] font-semibold leading-tight",
                      item.selected
                        ? "bg-sea text-action-foreground"
                        : "border border-sea/30 bg-sea-subtle text-sea",
                    )}
                  >
                    下一步
                  </span>
                )}
                <span>
                  {status === "unseen"
                    ? labels.unseen
                    : `${percent(item.point.mastery)} · ${item.hero ? shortHeroLabels[status] : labels[status]}`}
                </span>
              </span>
            </button>
          )
        })}

        {/* 列溢出「+N 个」入口 */}
        {motion.overflows.map((item) => (
          <div
            key={`more-${item.stage}`}
            className={cn("absolute flex justify-center motion-reduce:!transition-none", compact ? "w-[94px]" : "w-[118px]")}
            style={{ left: 0, top: 0, transform: `translate3d(${item.left}px, ${item.top}px, 0)` }}
          >
            <button
              type="button"
              aria-label={`查看阶段 ${item.stage} 全部知识点（还有 ${item.hidden} 个）`}
              onClick={() => onOpenStage(item.stage)}
              className="group -my-1.5 inline-flex min-h-11 min-w-11 items-center justify-center rounded-full focus-ring md:[@media(pointer:fine)]:min-h-8"
            >
              <span className="inline-flex h-6 items-center rounded-full border border-line bg-surface px-2.5 text-[11px] font-medium text-ink-soft transition-colors can-hover:group-hover:border-sea/45 can-hover:group-hover:text-sea">
                +{item.hidden} 个
              </span>
            </button>
          </div>
        ))}
      </div>

      {/* 左右滑出边界微淡提示 */}
      <span
        aria-hidden="true"
        className={cn(
          "pointer-events-none absolute inset-y-0 left-0 z-[2] w-6 bg-gradient-to-r from-surface to-transparent transition-opacity duration-200",
          canPrev ? "opacity-100" : "opacity-0",
        )}
      />
      <span
        aria-hidden="true"
        className={cn(
          "pointer-events-none absolute inset-y-0 right-0 z-[2] w-6 bg-gradient-to-l from-surface to-transparent transition-opacity duration-200",
          canNext ? "opacity-100" : "opacity-0",
        )}
      />
    </div>
  )
}

/** 阶段内全部知识点 / 查找弹窗里使用的 L2 发丝线列表行。 */
export function PickerNodeRow({
  point,
  active,
  hero,
  onSelect,
}: {
  point: Point
  active?: boolean
  hero?: boolean
  onSelect: (id: string) => void
}) {
  const status = classify(point)
  return (
    <button
      type="button"
      onClick={() => onSelect(point.id)}
      className={cn(
        "flex min-h-[48px] w-full items-center gap-3 rounded-sm px-2.5 py-2 text-left transition-colors duration-[140ms] ease-out-snappy can-hover:hover:bg-hover-soft focus-ring",
        active && "bg-sea-subtle/60",
      )}
    >
      <StatusDot status={status} size="md" />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <span className={cn("truncate text-[14px] font-medium", active ? "text-sea" : "text-ink")}>
            {nodeName(point.name)}
          </span>
          {hero && (
            <span className="shrink-0 rounded-full bg-sea-subtle px-1.5 py-px text-[10px] font-medium text-sea">
              下一步
            </span>
          )}
        </div>
        <div className="mt-0.5 text-[12px] tabular-nums text-ink-disabled">
          {status === "unseen" ? labels.unseen : `${percent(point.mastery)} · ${labels[status]}`}
        </div>
      </div>
      <ChevronRight className="size-4 shrink-0 text-ink-disabled" aria-hidden="true" />
    </button>
  )
}
