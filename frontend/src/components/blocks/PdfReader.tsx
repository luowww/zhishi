import { useEffect, useRef, useState } from "react"
import { useTheme } from "next-themes"
import * as pdfjsLib from "pdfjs-dist"
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url"
import "pdfjs-dist/web/pdf_viewer.css"
import { getApiBase } from "@/lib/api"
import { cn } from "@/lib/utils"

pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl

type Props = {
  docId: string
  className?: string
  /** 打开时滚到第几页（1 基） */
  initialPage?: number
  /** 当前页变化（用于进度保存 / 页码显示） */
  onPageChange?: (page: number) => void
}

/** 每页之间的间距（渲染前先铺占位，避免滚动条乱跳） */
const PAGE_GAP = 16

/**
 * PDF 原件阅读器（pdf.js）。
 *
 * 为什么不用 `<iframe src=".../file">`：浏览器内置阅读器是**独立文档**，
 * `window.getSelection()` 拿不到里面的选区，划词 tip 就废了。这里用 pdf.js
 * 在同一个文档里画 canvas + **文本层**，文字可选、能拿到页码，
 * `GlobalTipCapture` 只要看到 `[data-page]` / `[data-tip-doc]` 就能工作。
 *
 * 懒加载：先按第一页尺寸铺占位，IntersectionObserver 进入视口才真正渲染，
 * 800 页的书也不会一次把内存吃光。
 */
export function PdfReader({ docId, className, initialPage, onPageChange }: Props) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const pdfRef = useRef<pdfjsLib.PDFDocumentProxy | null>(null)
  const [pageCount, setPageCount] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [pageSize, setPageSize] = useState({ width: 720, height: 1018 })
  const [currentPage, setCurrentPage] = useState(initialPage ?? 1)
  /** 缩放：1 = 适应宽度，其它是相对容器宽度的倍数 */
  const [zoom, setZoom] = useState(1)
  /** zoom 变化时用它重挂页列表（否则已画的 canvas 不会按新尺寸重画） */
  const [zoomEpoch, setZoomEpoch] = useState(0)
  const { resolvedTheme } = useTheme()
  const isDark = resolvedTheme === "dark"
  const [nightInvert, setNightInvert] = useState(false)
  const renderedRef = useRef<Set<number>>(new Set())
  const renderingRef = useRef<Set<number>>(new Set())

  const pageStorageKey = `zhishi.pdf.page.${docId}`

  // 进度记忆：打开时回到上次那页
  useEffect(() => {
    let saved = 0
    try {
      saved = Number(window.localStorage.getItem(pageStorageKey) || 0)
    } catch {
      saved = 0
    }
    const start = initialPage ?? (Number.isFinite(saved) && saved > 0 ? saved : 1)
    setCurrentPage(start)
    // 等第一页渲染出来再滚，否则元素还没高度
    window.setTimeout(() => {
      containerRef.current
        ?.querySelector<HTMLElement>(`[data-page-placeholder="${start}"]`)
        ?.scrollIntoView({ block: "start" })
    }, 600)
    // 只在换文档时恢复
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docId])

  // 1) 加载文档
  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    renderedRef.current.clear()
    renderingRef.current.clear()

    const url = `${getApiBase()}/api/v1/kb/documents/${encodeURIComponent(docId)}/file`
    const task = pdfjsLib.getDocument({ url, withCredentials: true })
    task.promise.then(
      async (pdf) => {
        if (cancelled) {
          void pdf.destroy()
          return
        }
        pdfRef.current = pdf
        setPageCount(pdf.numPages)
        try {
          const first = await pdf.getPage(1)
          const vp = first.getViewport({ scale: 1 })
          setPageSize({ width: vp.width, height: vp.height })
        } catch {
          /* 用默认尺寸 */
        }
        setLoading(false)
      },
      (err: unknown) => {
        if (cancelled) return
        setError(err instanceof Error ? err.message : "PDF 加载失败")
        setLoading(false)
      },
    )

    return () => {
      cancelled = true
      void pdfRef.current?.destroy()
      pdfRef.current = null
    }
  }, [docId])

  // 2) 懒渲染 + 记录当前页
  useEffect(() => {
    const root = containerRef.current
    if (!root || !pageCount) return

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const el = entry.target as HTMLElement
          const pageNo = Number(el.dataset.pagePlaceholder || 0)
          if (!pageNo) continue
          if (entry.isIntersecting) {
            setCurrentPage(pageNo)
            void renderPage(pageNo, el)
          }
        }
      },
      { root: null, rootMargin: "600px 0px", threshold: 0.01 },
    )

    const placeholders = root.querySelectorAll<HTMLElement>("[data-page-placeholder]")
    placeholders.forEach((el) => observer.observe(el))
    return () => observer.disconnect()
    // renderPage 用 ref 里的 pdf，不随渲染变化
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageCount])

  useEffect(() => {
    onPageChange?.(currentPage)
    // 进度记忆：滚到哪存哪（同一个文档下次打开回到这里）
    try {
      window.localStorage.setItem(pageStorageKey, String(currentPage))
    } catch {
      /* 隐私模式写不进去就算了 */
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentPage])

  /** 渲染一页：canvas + 文本层（文本层带 data-page，tip 靠它认页码） */
  const renderPage = async (pageNo: number, placeholder: HTMLElement) => {
    const pdf = pdfRef.current
    if (!pdf) return
    if (renderedRef.current.has(pageNo) || renderingRef.current.has(pageNo)) return
    renderingRef.current.add(pageNo)

    try {
      const page = await pdf.getPage(pageNo)
      const baseVp = page.getViewport({ scale: 1 })
      const cssWidth = placeholder.clientWidth || pageSize.width
      const scale = cssWidth / baseVp.width
      const viewport = page.getViewport({ scale })

      const canvas = placeholder.querySelector("canvas")
      const textLayerDiv = placeholder.querySelector<HTMLElement>("[data-pdf-text-layer]")
      if (!canvas || !textLayerDiv) return

      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      canvas.width = Math.floor(viewport.width * dpr)
      canvas.height = Math.floor(viewport.height * dpr)
      canvas.style.width = `${Math.floor(viewport.width)}px`
      canvas.style.height = `${Math.floor(viewport.height)}px`
      const ctx = canvas.getContext("2d")
      if (!ctx) return
      ctx.scale(dpr, dpr)

      await page.render({ canvasContext: ctx, viewport }).promise

      // 文本层：pdf.js 自己算每个字的定位，选中后能拿到干净的文字
      textLayerDiv.innerHTML = ""
      textLayerDiv.style.width = `${Math.floor(viewport.width)}px`
      textLayerDiv.style.height = `${Math.floor(viewport.height)}px`
      const textContent = await page.getTextContent()
      const textLayer = new pdfjsLib.TextLayer({
        textContentSource: textContent,
        container: textLayerDiv,
        viewport,
      })
      await textLayer.render()

      placeholder.dataset.pageRendered = "1"
      renderedRef.current.add(pageNo)
    } catch {
      /* 单页失败不影响其它页 */
    } finally {
      renderingRef.current.delete(pageNo)
    }
  }

  /** 滚到某一页 */
  const scrollToPage = (pageNo: number) => {
    const el = containerRef.current?.querySelector<HTMLElement>(
      `[data-page-placeholder="${pageNo}"]`,
    )
    el?.scrollIntoView({ block: "start", behavior: "smooth" })
  }

  // 3) zoom 变了：清渲染标记、重挂列表、滚回当前页
  useEffect(() => {
    if (zoomEpoch === 0) return
    renderedRef.current.clear()
    renderingRef.current.clear()
    window.setTimeout(() => {
      containerRef.current
        ?.querySelector<HTMLElement>(`[data-page-placeholder="${currentPage}"]`)
        ?.scrollIntoView({ block: "start" })
    }, 120)
    // 只在缩放变化时跑
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [zoom])

  /** 改缩放：换档后重挂页列表（canvas 必须按新尺寸重画） */
  const changeZoom = (next: number) => {
    const clamped = Math.min(2, Math.max(0.5, Math.round(next * 100) / 100))
    if (clamped === zoom) return
    setZoom(clamped)
    setZoomEpoch((n) => n + 1)
  }

  if (error) {
    return (
      <div className={cn("p-6 text-small text-danger", className)}>
        PDF 加载失败：{error}
      </div>
    )
  }

  const pageHeight = Math.floor(pageSize.height * 1.0)
  const placeholderHeight = Math.max(400, pageHeight)

  return (
    <div className={cn("relative", className)} data-tip-doc={docId}>
      {/* 顶部工具条：页码 + 缩放 + 深色夜读反色 */}
      <div className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-2 border-b border-line-light bg-header-glass px-3 py-1.5">
        <span className="text-caption text-ink-soft tabular-nums">
          {loading ? "加载 PDF…" : `第 ${currentPage} / ${pageCount} 页`}
        </span>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            className="rounded-xs border border-line bg-surface px-2 py-0.5 text-caption text-ink-soft can-hover:hover:border-line-strong can-hover:hover:text-ink transition-colors"
            onClick={() => scrollToPage(Math.max(1, currentPage - 1))}
          >
            上一页
          </button>
          <button
            type="button"
            className="rounded-xs border border-line bg-surface px-2 py-0.5 text-caption text-ink-soft can-hover:hover:border-line-strong can-hover:hover:text-ink transition-colors"
            onClick={() => scrollToPage(Math.min(pageCount, currentPage + 1))}
          >
            下一页
          </button>
          <span className="mx-1 h-3.5 w-px bg-line" />
          <button
            type="button"
            aria-label="缩小"
            className="rounded-xs border border-line bg-surface px-1.5 py-0.5 text-caption text-ink-soft can-hover:hover:border-line-strong"
            onClick={() => changeZoom(zoom - 0.25)}
          >
            −
          </button>
          <span className="w-10 text-center text-caption tabular-nums text-ink-soft">
            {Math.round(zoom * 100)}%
          </span>
          <button
            type="button"
            aria-label="放大"
            className="rounded-xs border border-line bg-surface px-1.5 py-0.5 text-caption text-ink-soft can-hover:hover:border-line-strong"
            onClick={() => changeZoom(zoom + 0.25)}
          >
            +
          </button>
          <button
            type="button"
            className={cn(
              "rounded-xs border px-2 py-0.5 text-caption transition-colors",
              zoom === 1
                ? "border-sea/35 bg-sea-subtle text-sea font-medium"
                : "border-line bg-surface text-ink-soft can-hover:hover:border-line-strong",
            )}
            onClick={() => changeZoom(1)}
          >
            适应宽度
          </button>
          {isDark && (
            <button
              type="button"
              className={cn(
                "rounded-xs border px-2 py-0.5 text-caption transition-colors",
                nightInvert
                  ? "border-sea/40 bg-sea-subtle text-sea font-medium"
                  : "border-line bg-surface text-ink-soft can-hover:hover:border-line-strong",
              )}
              onClick={() => setNightInvert((v) => !v)}
              title="将白底 PDF 反色为深色护眼阅读"
            >
              {nightInvert ? "还原白纸" : "夜读反色"}
            </button>
          )}
        </div>
      </div>

      {/* 页容器：每页一个占位，进入视口才渲染；zoom 变化靠 key 重挂 */}
      <div
        key={zoomEpoch}
        ref={containerRef}
        className="flex flex-col items-center"
        style={{ gap: PAGE_GAP, paddingTop: PAGE_GAP }}
      >
        {Array.from({ length: pageCount }, (_, i) => i + 1).map((pageNo) => (
          <div
            key={pageNo}
            data-page-placeholder={pageNo}
            className="relative overflow-hidden rounded-sm bg-white shadow-card ring-1 ring-line-light"
            style={{
              width: `${Math.round(860 * zoom)}px`,
              maxWidth: "100%",
              aspectRatio: `${pageSize.width} / ${pageSize.height}`,
              minHeight: Math.min(placeholderHeight, 1200),
            }}
          >
            <canvas
              className={cn(
                "block h-auto w-full transition-[filter] duration-200",
                isDark &&
                  (nightInvert
                    ? "invert-[0.88] hue-rotate-180 contrast-[0.94]"
                    : "brightness-[0.88] contrast-[0.96]"),
              )}
            />
            {/* 文本层：绝对定位覆盖在 canvas 上，文字可选中 */}
            <div
              data-pdf-text-layer
              data-page={pageNo}
              className="textLayer absolute inset-0 select-text"
            />
            <div className="absolute bottom-2 right-2.5 rounded-xs bg-black/55 px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-white/90">
              {pageNo}
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}

