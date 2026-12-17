import { useEffect, useRef, useState } from "react"
import * as pdfjsLib from "pdfjs-dist"
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url"
import "pdfjs-dist/web/pdf_viewer.css"
import { getApiBase } from "@/lib/api"
import { PdfWordHover } from "./PdfWordHover"
import { cn } from "@/lib/utils"

pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl

type Props = {
  /** 已入库文档 id（与 fileUrl 二选一） */
  docId?: string
  /** 本地预览：object URL（上传前阅读用） */
  fileUrl?: string
  className?: string
  /** 打开时滚到第几页（1 基） */
  initialPage?: number
  /** 当前页变化（用于进度保存 / 页码显示） */
  onPageChange?: (page: number) => void
  /** 当前页文字（给左侧 Tina 做阅读上下文） */
  onPageText?: (page: number, text: string) => void
  /** 受控跳页（Tina 回复 [[jump:N]] 时用） */
  page?: number
  /** 外部已有工具条时隐藏 PdfReader 自己的工具条 */
  hideToolbar?: boolean
  /** 总页数（外部工具条显示页码） */
  onPageCount?: (count: number) => void
  /** 受控缩放（1 = 适应宽度；外部工具条用） */
  zoom?: number
}

/** 每页之间的间距（渲染前先铺占位，避免滚动条乱跳） */
const PAGE_GAP = 16

/**
 * 单页 canvas 的像素上限（宽 × 高 × dpr²）。
 *
 * iOS Safari 对单张 canvas 有 ~16.7M 像素的硬限制，超了不报错、直接画不出来；
 * 放大到 200% 时正好踩线，所以留 16M 余量并自动降到 1x。
 */
const MAX_CANVAS_PIXELS = 16_000_000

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
export function PdfReader({ docId, fileUrl, className, initialPage, onPageChange, onPageText, page, hideToolbar, onPageCount, zoom: zoomProp }: Props) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const pdfRef = useRef<pdfjsLib.PDFDocumentProxy | null>(null)
  const [pageCount, setPageCount] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [pageSize, setPageSize] = useState({ width: 720, height: 1018 })
  const [currentPage, setCurrentPage] = useState(initialPage ?? 1)
  /** 缩放：1 = 适应宽度，其它是相对容器宽度的倍数 */
  const [zoom, setZoom] = useState(zoomProp ?? 1)
  /** zoom 变化时用它重挂页列表（否则已画的 canvas 不会按新尺寸重画） */
  const [zoomEpoch, setZoomEpoch] = useState(0)
  /** 上一次生效的缩放：外部 props 与内置按钮共用，避免重复抬 epoch */
  const zoomRef = useRef(zoomProp ?? 1)
  const renderedRef = useRef<Set<number>>(new Set())
  const renderingRef = useRef<Set<number>>(new Set())

  const storageId = docId || fileUrl || "local-preview"
  const pageStorageKey = `zhishi.pdf.page.${storageId}`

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
  }, [storageId])

  // 1) 加载文档
  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    renderedRef.current.clear()
    renderingRef.current.clear()

    const url = fileUrl || `${getApiBase()}/api/v1/kb/documents/${encodeURIComponent(docId || "")}/file`
    const task = pdfjsLib.getDocument({ url, withCredentials: true })
    task.promise.then(
      async (pdf) => {
        if (cancelled) {
          void pdf.destroy()
          return
        }
        pdfRef.current = pdf
        setPageCount(pdf.numPages)
        onPageCount?.(pdf.numPages)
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
  }, [docId, fileUrl])

  // 2) 懒渲染 + 记录当前页
  //
  // 依赖必须带 zoomEpoch：缩放时页列表按 `key={zoomEpoch}` 重挂成**全新节点**，
  // 只盯着 pageCount 的话 observer 还在观察已经被移除的旧节点，新节点没人观察 →
  // 一页都不画，整页白屏（BUG-09，实测 175% 时 5 页里 4 页是 300×150 的空画布）。
  // 顺带在这里清渲染标记：新节点就是新的 canvas，旧的「已渲染」记录必须作废。
  useEffect(() => {
    const root = containerRef.current
    if (!root || !pageCount) return

    renderedRef.current.clear()
    renderingRef.current.clear()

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
  }, [pageCount, zoomEpoch])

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

      // 放大到 200% 时一页 canvas 可以到 1600×4200 CSS 像素，再乘 dpr=2 就是 54MB 位图，
      // Safari / 低内存 WebView 会直接放弃绘制（表现为整页空白）。超过像素上限就退回 1x。
      let dpr = Math.min(window.devicePixelRatio || 1, 2)
      if (viewport.width * viewport.height * dpr * dpr > MAX_CANVAS_PIXELS) dpr = 1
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
      // pdf.js TextLayer 的 span font-size 是 calc(var(--scale-factor) * Npx)；
      // 不设置这个变量时浏览器按默认字号画文字层，文字会比 canvas 大很多，
      // 选中时就会看到一大团错位文字。
      textLayerDiv.style.setProperty("--scale-factor", String(viewport.scale))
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

  // 外部工具条控制缩放。
  // 必须和内置按钮走同一条路（setZoom + 抬 zoomEpoch）：
  // 原来只 setZoom，页列表不重挂，已画的 canvas 停留在旧位图上（BUG-09 的另一半）。
  useEffect(() => {
    if (zoomProp == null) return
    const clamped = Math.min(2, Math.max(0.5, Math.round(zoomProp * 100) / 100))
    if (clamped === zoomRef.current) return
    zoomRef.current = clamped
    setZoom(clamped)
    setZoomEpoch((n) => n + 1)
  }, [zoomProp])

  // 3) zoom 变了：重挂列表后滚回当前页（渲染标记与重新 observe 在懒渲染那段里做）
  useEffect(() => {
    if (zoomEpoch === 0) return
    window.setTimeout(() => {
      containerRef.current
        ?.querySelector<HTMLElement>(`[data-page-placeholder="${currentPage}"]`)
        ?.scrollIntoView({ block: "start" })
    }, 120)
    // 缩放变化或画布宽度变化时回到当前页
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [zoom, zoomEpoch])

  /** 改缩放：换档后重挂页列表（canvas 必须按新尺寸重画） */
  // 画布拖宽/拖窄时重新渲染，避免 canvas 被 CSS 拉伸变糊或旁边留白
  useEffect(() => {
    const root = containerRef.current
    if (!root || !pageCount) return
    let width = root.clientWidth
    let timer: number | undefined
    const observer = new ResizeObserver(() => {
      const next = root.clientWidth
      if (Math.abs(next - width) < 8) return
      width = next
      if (timer) window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        renderedRef.current.clear()
        renderingRef.current.clear()
        setZoomEpoch((n) => n + 1)
      }, 140)
    })
    observer.observe(root)
    return () => {
      if (timer) window.clearTimeout(timer)
      observer.disconnect()
    }
  }, [pageCount])

  const changeZoom = (next: number) => {
    const clamped = Math.min(2, Math.max(0.5, Math.round(next * 100) / 100))
    if (clamped === zoom) return
    zoomRef.current = clamped
    setZoom(clamped)
    setZoomEpoch((n) => n + 1)
  }

  // 当前页文字：等文本层渲染完再交给阅读上下文（Tina 左侧提问用）
  useEffect(() => {
    if (!onPageText) return
    const timer = window.setTimeout(() => {
      const layer = containerRef.current?.querySelector<HTMLElement>(
        `[data-pdf-text-layer][data-page="${currentPage}"]`,
      )
      onPageText(currentPage, layer?.textContent || "")
    }, 350)
    return () => window.clearTimeout(timer)
  }, [currentPage, onPageText])

  // 受控跳页（例如 Tina 说「跳到第 3 页」）
  useEffect(() => {
    if (!page || page === currentPage || pageCount === 0) return
    const el = containerRef.current?.querySelector<HTMLElement>(
      `[data-page-placeholder="${page}"]`,
    )
    el?.scrollIntoView({ block: "start" })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page, pageCount])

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
    <PdfWordHover>
      <div className={cn("relative", className)} data-tip-doc={docId || undefined}>
      {/* 顶部工具条：页码 + 跳转（外部已有时不重复渲染） */}
      {!hideToolbar && (
      <div className="sticky top-0 z-10 flex items-center justify-between gap-2 border-b border-line-light bg-paper px-3 py-1.5">
        <span className="text-caption text-ink-tertiary">
          {loading ? "加载 PDF…" : `第 ${currentPage} / ${pageCount} 页`}
        </span>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            className="rounded border border-line px-2 py-0.5 text-caption text-ink-soft hover:border-primary/40"
            onClick={() => scrollToPage(Math.max(1, currentPage - 1))}
          >
            上一页
          </button>
          <button
            type="button"
            className="rounded border border-line px-2 py-0.5 text-caption text-ink-soft hover:border-primary/40"
            onClick={() => scrollToPage(Math.min(pageCount, currentPage + 1))}
          >
            下一页
          </button>
          <span className="mx-1 h-3.5 w-px bg-line" />
          <button
            type="button"
            aria-label="缩小"
            className="rounded border border-line px-1.5 py-0.5 text-caption text-ink-soft hover:border-primary/40"
            onClick={() => changeZoom(zoom - 0.25)}
          >
            −
          </button>
          <span className="w-10 text-center text-caption tabular-nums text-ink-tertiary">
            {Math.round(zoom * 100)}%
          </span>
          <button
            type="button"
            aria-label="放大"
            className="rounded border border-line px-1.5 py-0.5 text-caption text-ink-soft hover:border-primary/40"
            onClick={() => changeZoom(zoom + 0.25)}
          >
            +
          </button>
          <button
            type="button"
            className={cn(
              "rounded border px-2 py-0.5 text-caption transition-colors",
              zoom === 1
                ? "border-primary/40 bg-primary-soft text-primary"
                : "border-line text-ink-soft hover:border-primary/40",
            )}
            onClick={() => changeZoom(1)}
          >
            适应宽度
          </button>
        </div>
      </div>
      )}

      {/* 页容器：每页一个占位，进入视口才渲染；zoom 变化靠 key 重挂 */}
      <div
        key={zoomEpoch}
        ref={containerRef}
        className={`flex flex-col overflow-x-auto ${zoom > 1 ? "items-start" : "items-center"}`}
        style={{ gap: PAGE_GAP, paddingTop: PAGE_GAP }}
      >
        {Array.from({ length: pageCount }, (_, i) => i + 1).map((pageNo) => (
          <div
            key={pageNo}
            data-page-placeholder={pageNo}
            className="relative overflow-hidden bg-white shadow-xs"
            style={{
              // 1 = 适应宽度：跟着画布宽度一起变；放大时按百分比横向溢出
              width: `${Math.round(zoom * 100)}%`,
              maxWidth: zoom <= 1 ? "100%" : "none",
              flexShrink: 0,
              aspectRatio: `${pageSize.width} / ${pageSize.height}`,
              minHeight: Math.min(placeholderHeight, 1200),
            }}
          >
            <canvas className="block h-auto w-full" />
            {/* 文本层：绝对定位覆盖在 canvas 上，文字可选中 */}
            <div
              data-pdf-text-layer
              data-page={pageNo}
              className="textLayer absolute inset-0 select-text overflow-hidden"
            />
            <div className="absolute bottom-1 right-2 text-caption text-ink-disabled">
              {pageNo}
            </div>
          </div>
        ))}
      </div>
      </div>
    </PdfWordHover>
  )
}

