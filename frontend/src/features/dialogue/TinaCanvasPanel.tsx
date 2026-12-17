/**
 * Tina 工作台的右侧多功能画布容器。
 *
 * 职责边界（见 canvas/types.ts）：
 * - 壳层只负责「模式切换 / 宽度拖拽 / 放大 / 收起 / 演示资料提示」
 * - 每个 mode 的具体内容由 canvas/ 下独立组件实现，统一收 CanvasCommonProps
 * - 壳层把 onAskTina 透传下去，画布里的「帮我讲/查/出题」会追加到左侧对话
 *
 * 动画只用 CSS：容器宽度 transition，模式内容 animate-page-in 重挂载。
 */

import { useEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"
import type { CSSProperties, MouseEvent as ReactMouseEvent, RefObject } from "react"
import { ArrowLeftRight, PanelRightOpen, X } from "lucide-react"

import { cn } from "@/lib/utils"
import { CANVAS_MODE_META, MODE_ORDER } from "./canvasModes"
import { DocsCanvas } from "./canvas/DocsCanvas"
import { GraphCanvas } from "./canvas/GraphCanvas"
import { LearnCanvas } from "./canvas/LearnCanvas"
import { QuizCanvas } from "./canvas/QuizCanvas"
import { MorePanel } from "./MorePanel"
import type { AskTina, CanvasCommonProps, CanvasMode, DocLite, DocsCanvasHandle } from "./canvas/types"

export type TinaCanvasPanelProps = {
  /** null = 收起成图标栏 */
  mode: CanvasMode | null
  /** 放大为整个 Tina 页面 */
  full: boolean
  /** 展开时的宽度（px），由壳层持久化 */
  width: number
  docs: DocLite[]
  docsAreDemo: boolean
  docsLoading: boolean
  /** 伴读指令通过它执行 jumpTo / highlight */
  docsRef: RefObject<DocsCanvasHandle | null>
  busy?: boolean
  onModeChange: (mode: CanvasMode | null) => void
  onFullChange: (full: boolean) => void
  /** 交换 Tina 与画布左右位置 */
  onSwapSide?: () => void
  onWidthChange: (width: number) => void
  onAskTina: AskTina
  onToast: CanvasCommonProps["onToast"]
  /** 输入框选中的待预览文件（先预览，确认后再入库） */
  previewFile?: File | null
  onPreviewConsumed?: () => void
  onReadingContext?: CanvasCommonProps["onReadingContext"]
  onDocsChanged?: () => void
}

/** 画布内容骨架屏：只在资料首刷时出现，避免画布置于「空数据」状态闪一下 */
function CanvasSkeleton() {
  return (
    <div className="space-y-2.5 animate-page-in" aria-label="画布加载中" role="status">
      <div className="h-4 w-24 animate-pulse rounded bg-surface-soft" />
      <div className="grid grid-cols-2 gap-2.5">
        {Array.from({ length: 4 }).map((_, i) => (
          <div key={i} className="h-20 animate-pulse rounded-xl bg-surface-soft" style={{ animationDelay: `${i * 80}ms` }} />
        ))}
      </div>
      <div className="h-24 animate-pulse rounded-xl bg-surface-soft" />
    </div>
  )
}

export function TinaCanvasPanel({
  mode,
  full,
  width,
  docs,
  docsAreDemo,
  docsLoading,
  docsRef,
  busy = false,
  onModeChange,
  onFullChange,
  onSwapSide,
  onWidthChange,
  onAskTina,
  onToast,
  previewFile,
  onPreviewConsumed,
  onReadingContext,
  onDocsChanged,
}: TinaCanvasPanelProps) {
  const [docsSubview, setDocsSubview] = useState("list")
  const [canvasHeaderSlot, setCanvasHeaderSlot] = useState<HTMLElement | null>(null)
  // 拖拽期间挂 window 监听；组件卸载时兜底移除，避免切页后残留
  const dragCleanupRef = useRef<(() => void) | null>(null)
  const [dragging, setDragging] = useState(false)

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.()
    }
  }, [])

  // 放大时按 Esc 还原
  useEffect(() => {
    if (!full) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onFullChange(false)
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [full, onFullChange])

  useEffect(() => {
    const mq = window.matchMedia("(min-width: 1024px)")
    const update = () => {
      setCanvasHeaderSlot(mq.matches ? document.getElementById("topbar-canvas-actions") : null)
    }
    update()
    mq.addEventListener("change", update)
    return () => mq.removeEventListener("change", update)
  }, [])

  const startDrag = (e: ReactMouseEvent) => {
    e.preventDefault()
    const startX = e.clientX
    const startWidth = width
    setDragging(true)

    const move = (ev: MouseEvent) => {
      // 往左拖变宽，往右拖变窄
      onWidthChange(startWidth + (startX - ev.clientX))
    }
    const cleanup = () => {
      window.removeEventListener("mousemove", move)
      window.removeEventListener("mouseup", cleanup)
      document.body.style.cursor = ""
      document.body.style.userSelect = ""
      dragCleanupRef.current = null
      setDragging(false)
    }

    document.body.style.cursor = "col-resize"
    document.body.style.userSelect = "none"
    window.addEventListener("mousemove", move)
    window.addEventListener("mouseup", cleanup)
    dragCleanupRef.current = cleanup
  }


  // ── 收起：图标栏（桌面）；手机上完全收起（画布从卡片/侧栏再打开） ──
  if (!mode) {
    return (
      <aside className="animate-canvas-collapse hidden w-12 shrink-0 flex-col items-center gap-1 border-l border-line-soft bg-paper/60 py-3 lg:flex" style={{ "--canvas-w": `${width}px` } as CSSProperties}>
        <button
          type="button"
          onClick={() => onModeChange("learn")}
          title="展开画布"
          aria-label="展开画布"
          className="flex h-9 w-9 items-center justify-center rounded-[6px] text-ink-tertiary transition-colors hover:bg-sea-subtle hover:text-sea"
        >
          <PanelRightOpen className="h-[18px] w-[18px]" />
        </button>
        <div className="my-1 h-px w-6 bg-line-soft" />
        {MODE_ORDER.map((item) => {
          const meta = CANVAS_MODE_META[item]
          const Icon = meta.icon
          return (
            <button
              key={item}
              type="button"
              onClick={() => onModeChange(item)}
              title={`打开${meta.title}`}
              aria-label={`打开${meta.title}画布`}
              className="flex h-9 w-9 items-center justify-center rounded-[6px] text-ink-soft transition-colors hover:bg-paper-2 hover:text-ink"
            >
              <Icon className="h-[18px] w-[18px]" strokeWidth={1.8} />
            </button>
          )
        })}
        <span className="mt-auto text-[10px] font-medium tracking-wider text-ink-disabled [writing-mode:vertical-rl]">
          画布
        </span>
      </aside>
    )
  }

  // 打开资料阅读/预览时，收起「资料 + 模式 tabs」这组高标题头，
  // 只保留 DocsCanvas 自己的「返回 + 页码 + 上一页/下一页」条
  const readerFocus = mode === "docs" && (docsSubview === "reader" || docsSubview === "preview")

  const common: CanvasCommonProps = {
    docs,
    docsAreDemo,
    onAskTina,
    full,
    onMaximize: onFullChange,
    onToast,
    onOpenMode: onModeChange,
    previewFile,
    onPreviewConsumed,
    onReadingContext,
    onDocsChanged,
    onSubviewChange: setDocsSubview,
  }

  const renderCanvas = () => {
    if (mode === "learn") return <LearnCanvas {...common} />
    if (mode === "quiz") return <QuizCanvas {...common} />
    if (mode === "docs") return <DocsCanvas ref={docsRef} {...common} />
    if (mode === "graph") return <GraphCanvas {...common} />
    return <MorePanel />
  }

  const renderCanvasHeader = (inTopbar: boolean) => (
    <div
      className={cn(
        "flex items-center gap-1.5",
        inTopbar
          ? "relative"
          : "shrink-0 justify-end border-b border-line-soft bg-paper/80 px-2.5 py-2",
      )}
    >
      <div
        className="flex flex-wrap items-center justify-end gap-1"
        role="tablist"
        aria-label="画布模式"
      >
        {MODE_ORDER.map((item) => {
          const itemMeta = CANVAS_MODE_META[item]
          const Icon = itemMeta.icon
          const active = item === mode
          return (
            <button
              key={item}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => onModeChange(item)}
              title={itemMeta.title}
              className={cn(
                "inline-flex h-8 shrink-0 items-center justify-center rounded-full transition-[background-color,border-color,color] duration-200",
                active
                  ? "gap-1.5 bg-sea px-3 text-paper shadow-sm"
                  : "w-8 text-ink-tertiary hover:bg-surface-soft hover:text-ink",
              )}
            >
              <Icon className="h-3.5 w-3.5" strokeWidth={2} />
              {active ? <span className="text-[11px] font-medium">{itemMeta.title}</span> : null}
            </button>
          )
        })}
      </div>
      {onSwapSide && !full ? (
        <button
          type="button"
          onClick={onSwapSide}
          title="切换 Tina / 页面位置"
          aria-label="切换 Tina 和画布位置"
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-ink-tertiary transition-colors hover:bg-surface-soft hover:text-ink-primary"
        >
          <ArrowLeftRight className="h-4 w-4" />
        </button>
      ) : null}
      <button
        type="button"
        onClick={() => onModeChange(null)}
        title="收起画布"
        aria-label="收起画布"
        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-ink-tertiary transition-colors hover:bg-surface-soft hover:text-ink-primary"
      >
        <X className="h-4 w-4" />
      </button>
    </div>
  )

  return (
    <aside
      className={cn(
        "z-30 flex h-full min-h-0 w-full shrink-0 flex-col border-l border-line-soft bg-paper",
        // 非全屏时才是贴边的侧栏（relative + 可拖宽度）；全屏必须去掉这两个，
        // 否则 relative / lg:w-[var] 会盖过 fixed/w-full（实测全屏只有 760px 宽）
        !full && "animate-canvas-expand relative overflow-hidden transition-[width,opacity] duration-300 ease-out",
        // 三个分支必须互斥：全屏时**不能**再挂 lg:w-*，否则 lg:w-0 会盖过 w-full，
        // 画布宽度算成 0（勾「不需要 Tina 辅导」→ 自动全屏 → 题目全挤成一条竖线）。
        !full && mode && "lg:w-[var(--canvas-w)]",
        !full && !mode && "lg:w-0 lg:border-l-0 lg:opacity-0 lg:pointer-events-none",
        // 手机上画布铺满一屏（从卡片进来就是全屏工作区）；收起时滑出
        !full && mode && "max-lg:fixed max-lg:inset-0 max-lg:z-50 max-lg:border-l-0",
        !full &&
          !mode &&
          "max-lg:fixed max-lg:inset-0 max-lg:z-50 max-lg:border-l-0 max-lg:translate-x-full max-lg:opacity-0 max-lg:pointer-events-none max-lg:transition-transform",
        full && "fixed inset-0 z-50 w-full border-l-0 bg-paper",
      )}
      style={{ "--canvas-w": `${width}px` } as CSSProperties}
      aria-label="Tina 画布"
    >
      {/* 左边缘拖拽条（放大/手机时不出现） */}
      {!full && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="拖动调整画布宽度"
          title="拖动调整宽度"
          onMouseDown={startDrag}
          className={cn(
            "absolute bottom-0 left-0 top-0 z-20 hidden w-1.5 -translate-x-1/2 cursor-col-resize items-center justify-center lg:flex",
            "group",
          )}
        >
          <span
            className={cn(
              "h-10 w-1 rounded-full transition-colors",
              dragging ? "bg-sea" : "bg-line-soft group-hover:bg-sea/50",
            )}
          />
        </div>
      )}

      {!readerFocus && (
        <>
          {canvasHeaderSlot && !full
            ? createPortal(renderCanvasHeader(true), canvasHeaderSlot)
            : null}
          {(!canvasHeaderSlot || full) ? renderCanvasHeader(false) : null}
        </>
      )}
      {/* 画布主体：只挂载当前 mode，切换重放淡入 */}
      <div data-canvas-body className={`scroll-thin min-h-0 flex-1 ${mode === "quiz" ? "overflow-hidden" : "overflow-y-auto"} ${readerFocus ? "p-0" : "p-3 sm:p-4"}`}>
        <div className={cn("mx-auto w-full max-w-[1000px]", mode === "quiz" && "h-full")}>
          {docsAreDemo && mode !== "learn" && (
            <div className="mb-2.5 rounded-lg border border-line-soft bg-paper-2/70 px-3 py-1.5 text-[11px] text-ink-tertiary">
              画布里先用演示资料；上传自己的资料后会自动换成你的书。
            </div>
          )}
          {docsLoading && docs.length === 0 && mode !== "more" ? (
            <CanvasSkeleton />
          ) : (
            <div key={mode} className={cn("animate-page-in", mode === "quiz" && "h-full min-h-0")}>
              {renderCanvas()}
            </div>
          )}
        </div>
      </div>

      {busy && (
        <div className="pointer-events-none absolute bottom-3 right-3 rounded-full bg-ink/80 px-2.5 py-1 text-[11px] text-paper shadow-sm">
          Tina 正在回话…
        </div>
      )}
    </aside>
  )
}




