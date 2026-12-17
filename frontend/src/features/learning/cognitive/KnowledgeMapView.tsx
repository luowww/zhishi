import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react"
import { ChevronRight, CircleHelp, Maximize2, Minimize2, Search } from "lucide-react"
import { useUI } from "@/context/UIContext"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { BottomSheet } from "@/components/ui/bottom-sheet"
import { SearchInput } from "@/components/ui/search-input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet"
import { Switch } from "@/components/ui/switch"
import { Spinner } from "@/components/ui/spinner"
import type { TagStats } from "@/types"
import { NodeDetailPanel } from "./NodeDetailPanel"
import { classify, labels, nodeName, percent, type Status } from "./types"
import { stageLayout } from "./stageLayout"
import { buildStageWindow, computeVisibleStageCount } from "./mapMotion"
import {
  MapLegendItems,
  PickerNodeRow,
  StageCanvas,
  StageRail,
  StatusDot,
  rowHeight,
  type Layout,
} from "./KnowledgePaths"
import type { Diagnosis } from "./useCognitiveDiagnosis"

function subscribe(change: () => void) {
  window.addEventListener("resize", change)
  return () => window.removeEventListener("resize", change)
}

export function useWidth() {
  return useSyncExternalStore(subscribe, () => window.innerWidth)
}

export const detailMode = (width: number, tinaOpen: boolean) =>
  width < 768 ? "bottom" : width < 1280 || tinaOpen ? "sheet" : "rail"

type Filter = Status | "all"

function StatusFilter({ value, change }: { value: Filter; change: (value: Filter) => void }) {
  return (
    <Select value={value} onValueChange={(v) => change(v as Filter)}>
      <SelectTrigger className="h-8 w-[112px] text-[13px] max-md:min-h-11 max-md:w-auto" aria-label="按掌握状态筛选">
        <SelectValue />
      </SelectTrigger>
      <SelectContent className="z-[100]">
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
  open,
  mobile,
  title,
  close,
  children,
}: {
  open: boolean
  mobile: boolean
  title: string
  close: () => void
  children: ReactNode
}) {
  return mobile ? (
    <BottomSheet open={open} title={title} onClose={close}>
      {children}
    </BottomSheet>
  ) : (
    <Sheet
      open={open}
      onOpenChange={(v) => {
        if (!v) close()
      }}
    >
      <SheetContent
        aria-describedby={undefined}
        className="gap-0 [animation-timing-function:var(--ease-fluid)] data-[state=open]:[animation-duration:var(--dur-sheet-open)] data-[state=closed]:[animation-duration:var(--dur-sheet-close)] motion-reduce:!animate-page-tab"
      >
        <SheetTitle className="border-b border-line-light px-4 py-3 text-[15px] font-semibold">{title}</SheetTitle>
        <div className="overflow-y-auto">{children}</div>
      </SheetContent>
    </Sheet>
  )
}

function PointPicker({
  columns,
  activeId,
  heroId,
  select,
}: Pick<Layout, "columns"> & {
  activeId?: string
  heroId?: string
  select: (id: string) => void
}) {
  const [q, setQ] = useState("")
  const [filter, setFilter] = useState<Filter>("all")
  const query = q.trim().toLowerCase()
  const groups = columns
    .map((c) => ({
      ...c,
      all: c.all.filter(
        (n) => n.name.toLowerCase().includes(query) && (filter === "all" || classify(n) === filter),
      ),
    }))
    .filter((c) => c.all.length)

  return (
    <div className="pb-6 md:px-4">
      <div className="sticky top-0 z-10 flex flex-wrap items-center gap-2 border-b border-line-light bg-surface-elevated py-3 md:bg-surface">
        <div className="min-w-0 flex-1 [&>div]:w-full">
          <SearchInput
            aria-label="搜索知识点"
            placeholder="搜索知识点"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
        </div>
        <StatusFilter value={filter} change={setFilter} />
      </div>
      {groups.map((c) => (
        <section key={c.number} className="mt-4">
          <h3 className="mb-1 px-2 text-caption font-medium text-ink-disabled">
            阶段 {c.number} · {c.all.length} 个
          </h3>
          <div className="divide-y divide-line-light border-y border-line-light">
            {c.all.map((n) => (
              <PickerNodeRow
                key={n.id}
                point={n}
                active={n.id === activeId}
                hero={n.id === heroId}
                onSelect={select}
              />
            ))}
          </div>
        </section>
      ))}
      {!groups.length && (
        <div className="py-8 text-center">
          <Button
            variant="ghost"
            onClick={() => {
              setQ("")
              setFilter("all")
            }}
          >
            没有找到匹配的知识点 · 清空筛选
          </Button>
        </div>
      )}
    </div>
  )
}

/**
 * 知识地图工作区（DESIGN.md 模板 C/D 无框 L1 连续纸面 × 原 Web 聚焦画布）：
 * - 桌面宽屏（>=1280px 且未开 Tina）：左全幅聚焦画布 + 右 304px 1px 细线常驻详情栏，默认聚焦「下一步」；
 * - 平板/窄屏/开 Tina/全屏：画布占满宽度，点选节点以侧滑抽屉打开详情；
 * - 手机端（<768px）：顶部可横滑阶段进度轴 + 紧凑焦点画布（支持左右滑切阶段）+ 底部焦点条 + 原生 BottomSheet 详情。
 */
export function KnowledgeMapView({ d, tags }: { d: Diagnosis; tags: TagStats[] }) {
  const { tinaOpen } = useUI()
  const width = useWidth()
  const [full, setFull] = useState(false)
  const mode = detailMode(width, tinaOpen || full)
  const mobile = mode === "bottom"
  const [q, setQ] = useState("")
  const [filter, setFilter] = useState<Filter>("all")
  const [picker, setPicker] = useState<number | "all">()
  const [cursor, setCursor] = useState<string>()
  const [activeStageIdx, setActiveStageIdx] = useState(0)
  const [canvasSize, setCanvasSize] = useState({ width: 0, height: 0 })
  const canvasBoxRef = useRef<HTMLDivElement>(null)

  const requested = d.params.get("node") || undefined
  const hero = d.graph.next_nodes?.[0]?.id
  const focusCandidate = requested ?? cursor ?? hero

  useEffect(() => {
    const el = canvasBoxRef.current
    if (!el || typeof ResizeObserver === "undefined") return
    const update = () => setCanvasSize({ width: el.clientWidth, height: el.clientHeight })
    update()
    const observer = new ResizeObserver(update)
    observer.observe(el)
    return () => observer.disconnect()
  }, [mode, full])

  const maxPerCol = Math.max(
    2,
    Math.min(5, Math.floor((Math.max(canvasSize.height, mobile ? 340 : 420) - 96) / rowHeight)),
  )

  const layout = stageLayout(
    d.graph,
    d.onlyVisited,
    mobile ? "" : q,
    mobile ? "all" : filter,
    focusCandidate,
    maxPerCol,
  )
  const { columns } = layout
  const points = columns.flatMap((c) => c.all)
  const focusPoint =
    points.find((n) => n.id === requested) ??
    points.find((n) => n.id === cursor) ??
    points.find((n) => n.id === hero) ??
    points[0]
  const activeId = focusPoint?.id
  const overlaySelected = requested ? points.find((n) => n.id === requested) : undefined

  const activePointStageIdx = activeId
    ? Math.max(
        0,
        columns.findIndex((c) => c.all.some((n) => n.id === activeId)),
      )
    : 0

  useEffect(() => {
    if (columns.length === 0) return
    setActiveStageIdx((prev) => {
      if (activeId) {
        const idx = columns.findIndex((c) => c.all.some((n) => n.id === activeId))
        if (idx >= 0) return idx
      }
      return Math.max(0, Math.min(columns.length - 1, prev))
    })
  }, [activeId, columns])

  const clampedStageIdx = Math.max(0, Math.min(Math.max(0, columns.length - 1), activeStageIdx))
  const measuredW = canvasSize.width || (mobile ? Math.max(320, width) : Math.max(600, width - (mode === "rail" ? 560 : 280)))
  const maxVisibleStages = computeVisibleStageCount(measuredW, mobile)
  const stageWindow = buildStageWindow(columns.length, clampedStageIdx, maxVisibleStages)

  const openDetail = (id: string) => {
    setCursor(id)
    const idx = columns.findIndex((c) => c.all.some((n) => n.id === id))
    if (idx >= 0) setActiveStageIdx(idx)
    d.change({ node: id })
  }

  const handleNodeTap = (id: string) => {
    setCursor(id)
    const idx = columns.findIndex((c) => c.all.some((n) => n.id === id))
    if (idx >= 0) setActiveStageIdx(idx)
    if (mode === "rail") {
      // 桌面宽屏常驻右侧详情栏，直接切换焦点
      d.change({ node: id })
    } else if (mobile) {
      // 手机端首次点击聚焦节点看连线，再次点击已聚焦节点直接拉起详情抽屉
      if (id === activeId) d.change({ node: id })
    } else {
      // 平板/侧滑抽屉模式：点击直接展开详情
      d.change({ node: id })
    }
  }

  const closeDetail = () => d.change({ node: undefined })

  const jumpStage = (index: number) => {
    const clamped = Math.max(0, Math.min(columns.length - 1, index))
    setActiveStageIdx(clamped)
    const col = columns[clamped]
    if (col && (!activeId || !col.all.some((n) => n.id === activeId))) {
      const nextPoint = col.all.find((n) => n.id === hero) ?? col.shown[0] ?? col.all[0]
      if (nextPoint) {
        setCursor(nextPoint.id)
        if (mode === "rail") d.change({ node: nextPoint.id })
      }
    }
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (picker !== undefined) {
          setPicker(undefined)
          return
        }
        if (full) {
          setFull(false)
          return
        }
        if (mode !== "rail" && requested) closeDetail()
        return
      }
      if (picker !== undefined) return
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return
      const tag = document.activeElement?.tagName
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return
      const dir = e.key === "ArrowLeft" ? -1 : 1
      setActiveStageIdx((cur) => Math.max(0, Math.min(Math.max(0, columns.length - 1), cur + dir)))
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [columns.length, full, mode, picker, requested])

  const visited = d.graph.nodes.filter((n) => classify(n) !== "unseen").length
  const total = d.graph.nodes.length
  const pickerColumns = picker === "all" ? columns : columns.filter((c) => c.number === picker)
  const focusStageNumber = columns[activePointStageIdx]?.number
  const focusStatus = focusPoint ? classify(focusPoint) : undefined

  const emptyState = (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 py-12 text-center">
      {d.graphLoading ? (
        <div className="flex items-center gap-2 text-[13.5px] text-ink-soft">
          <Spinner />
          正在读取知识地图…
        </div>
      ) : (
        <>
          <p className="text-[14px] text-ink-soft">
            {d.graph.nodes.length === 0
              ? d.graphError
                ? "知识地图暂时没拉取出来，再试一次就好。"
                : "这个学科暂时还没有先修知识图谱。"
              : "当前筛选条件下没有匹配的知识点。"}
          </p>
          {d.graph.nodes.length === 0 && d.graphError && (
            <Button variant="secondary" size="sm" onClick={() => void d.refresh()}>
              重新加载
            </Button>
          )}
          {d.graph.nodes.length > 0 && (
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                setQ("")
                setFilter("all")
                if (d.onlyVisited) d.change({ visited: undefined })
              }}
            >
              清空筛选
            </Button>
          )}
        </>
      )}
    </div>
  )

  return (
    <div
      className={cn(
        "flex min-h-0 flex-1 flex-col bg-surface",
        full && "fixed inset-0 z-50 bg-surface",
      )}
    >
      {/* 极简工具条（单行贴边发丝线，去多余盒框） */}
      <div className="flex min-h-[42px] shrink-0 items-center justify-between gap-2 border-b border-line-light px-3 py-1.5 md:px-4">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {mobile ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              shape="pill"
              className="min-h-9 shrink-0"
              onClick={() => setPicker("all")}
            >
              <Search className="size-3.5" aria-hidden="true" />
              查找
            </Button>
          ) : (
            <>
              <div className="w-[200px] shrink-0 [&>div]:w-full [&_input]:h-8 [&_input]:text-[13px]">
                <SearchInput
                  aria-label="搜索知识点"
                  placeholder="搜索知识点…"
                  value={q}
                  onChange={(e) => setQ(e.target.value)}
                />
              </div>
              <StatusFilter value={filter} change={setFilter} />
            </>
          )}
          <label className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 text-[12.5px] text-ink-soft select-none">
            <Switch
              checked={d.onlyVisited}
              onCheckedChange={(v) => d.change({ visited: v ? "1" : undefined })}
              aria-label="仅看已学"
            />
            <span>仅看已学</span>
          </label>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {!mobile && total > 0 && (
            <span className="mr-1 text-[12px] tabular-nums text-ink-disabled">
              已接触 <b className="font-medium text-ink-soft">{visited}</b> / {total}
            </span>
          )}
          <Popover>
            <PopoverTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label="查看图谱说明与图例"
                title="阶段分层与图例"
              >
                <CircleHelp className="size-4" aria-hidden="true" />
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="w-72 space-y-2.5 p-3 text-[12px] leading-relaxed text-ink-soft">
              <p>阶段按知识点之间的先修依赖分层（不等于教材章节），越靠左越基础，越靠右越进阶。</p>
              <div className="flex flex-wrap gap-x-3 gap-y-1.5 border-t border-line-light pt-2 text-[11.5px] text-ink-soft">
                <MapLegendItems />
              </div>
            </PopoverContent>
          </Popover>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={full ? "退出全屏" : "全屏"}
            title={full ? "退出全屏" : "全屏查看"}
            onClick={() => setFull((v) => !v)}
          >
            {full ? <Minimize2 className="size-4" aria-hidden="true" /> : <Maximize2 className="size-4" aria-hidden="true" />}
          </Button>
        </div>
      </div>

      {/* 轻量阶段进度轴（桌面与手机通用，还原原 Web StageRail） */}
      {columns.length > 0 && (
        <StageRail
          columns={columns}
          window={stageWindow}
          activeIndex={clampedStageIdx}
          heroId={hero}
          onStageChange={jumpStage}
        />
      )}

      {/* 主画布 + 右侧 1px 细线常驻详情栏（桌面宽屏） */}
      <div className="flex min-h-0 flex-1">
        <div ref={canvasBoxRef} className="flex min-h-0 min-w-0 flex-1 flex-col">
          {columns.length === 0 ? (
            emptyState
          ) : (
            <StageCanvas
              columns={columns}
              edges={layout.edges}
              window={stageWindow}
              activeIndex={clampedStageIdx}
              selectedId={activeId}
              heroId={hero}
              compact={mobile}
              onSelect={handleNodeTap}
              onStageChange={jumpStage}
              onOpenStage={(stageNumber) => setPicker(stageNumber)}
            />
          )}

          {/* 桌面端底部极简图例栏（1px 发丝线，无卡片框） */}
          {!mobile && columns.length > 0 && (
            <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-t border-line-light bg-surface px-4 py-1.5 text-[11px] text-ink-disabled">
              <MapLegendItems />
            </div>
          )}

          {/* 手机端底部焦点操作条（点击拉起原生 BottomSheet） */}
          {mobile && focusPoint && focusStatus && (
            <div className="flex shrink-0 items-center justify-between gap-2 border-t border-line-light bg-surface px-3.5 py-2">
              <div className="flex min-w-0 items-center gap-2">
                <StatusDot status={focusStatus} size="md" />
                <div className="min-w-0">
                  <div className="truncate text-[13.5px] font-medium text-ink">{nodeName(focusPoint.name)}</div>
                  <div className="text-[11.5px] tabular-nums text-ink-disabled">
                    {focusStageNumber ? `阶段 ${focusStageNumber} · ` : ""}
                    {focusStatus === "unseen" ? labels.unseen : `${percent(focusPoint.mastery)} · ${labels[focusStatus]}`}
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => openDetail(focusPoint.id)}
                className="inline-flex min-h-10 shrink-0 items-center gap-0.5 rounded-full bg-sea-subtle px-3.5 text-[13px] font-medium text-sea transition-transform active:scale-[0.97] focus-ring"
              >
                <span>查看详情</span>
                <ChevronRight className="size-4" aria-hidden="true" />
              </button>
            </div>
          )}
        </div>

        {/* 桌面宽屏右侧 1px 细线常驻详情栏（零布局抖动，默认聚焦「下一步」） */}
        {mode === "rail" && focusPoint && (
          <aside
            aria-label="知识点详情"
            className="flex w-[304px] shrink-0 flex-col border-l border-line-light bg-surface"
          >
            <div className="flex h-10 shrink-0 items-center justify-between border-b border-line-light px-4">
              <span className="text-[13px] font-semibold text-ink">知识点详情</span>
              {focusStageNumber && (
                <span className="text-[11.5px] tabular-nums text-ink-disabled">阶段 {focusStageNumber}</span>
              )}
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto">
              <NodeDetailPanel
                point={focusPoint}
                d={d}
                tags={tags}
                stage={focusStageNumber}
                select={openDetail}
                onAsk={() => {}}
              />
            </div>
          </aside>
        )}
      </div>

      {/* 平板 / 窄屏 / 手机端节点详情抽屉 */}
      {mode !== "rail" && (
        <Overlay
          open={Boolean(overlaySelected)}
          mobile={mobile}
          title={overlaySelected ? nodeName(overlaySelected.name) : "知识点详情"}
          close={closeDetail}
        >
          {overlaySelected && (
            <NodeDetailPanel
              point={overlaySelected}
              d={d}
              tags={tags}
              stage={columns.find((c) => c.all.some((n) => n.id === overlaySelected.id))?.number}
              select={openDetail}
              onAsk={closeDetail}
            />
          )}
        </Overlay>
      )}

      {/* 查找 / 阶段全部知识点弹层 */}
      <Overlay
        open={picker !== undefined}
        mobile={mobile}
        title={picker === "all" ? "查找知识点" : `阶段 ${picker} 全部知识点`}
        close={() => setPicker(undefined)}
      >
        {picker !== undefined && (
          <PointPicker
            columns={pickerColumns}
            activeId={activeId}
            heroId={hero}
            select={(id) => {
              setPicker(undefined)
              openDetail(id)
            }}
          />
        )}
      </Overlay>
    </div>
  )
}
