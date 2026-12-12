import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react"
import { ArrowLeft, ChevronLeft, ChevronRight, Copy, Loader2, Maximize2, Minimize2 } from "lucide-react"

import { DictHover } from "@/components/blocks/DictHover"
import { MarkdownWithMath } from "@/components/blocks/MarkdownWithMath"
import { PdfReader } from "@/components/blocks/PdfReader"
import { ReadingDocumentPane } from "@/features/companion/ReadingDocumentPane"
import { kbApi } from "@/lib/api"
import type { DocumentContentMeta, DocumentPage, DocumentPageDetail } from "@/types"

import type { DocLite, ReadingContext } from "../types"

export type DocPageReaderHandle = {
  /** 跳到第 N 页（1 基） */
  jumpTo: (page: number) => void
  /** 高亮关键词（自动找页） */
  highlight: (word: string) => void
}

type Props = {
  doc: DocLite
  onBack: () => void
  onToast: (message: string, kind?: "info" | "success" | "error") => void
  onReadingContext?: (context: ReadingContext | null) => void
  /** 画布是否已铺满整个 Tina 页面（与其他画布共用壳层同一个 full 状态） */
  full?: boolean
  onMaximize?: (full: boolean) => void
}

function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isPdfMode(meta: DocumentContentMeta | null): boolean {
  if (!meta) return false
  if (meta.preview_mode === "pdf") return true
  const type = String(meta.file_type || "").toLowerCase()
  return type === "pdf" && Boolean(meta.has_raw_file)
}

function isDocxMode(meta: DocumentContentMeta | null): boolean {
  if (!meta) return false
  const type = String(meta.file_type || "").toLowerCase()
  return (type === "docx" || type === "doc") && Boolean(meta.has_raw_file)
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/**
 * 资料阅读：PDF 原版交给 PdfReader（自带滚动/页码/缩放）；
 * 解析稿把所有页连续铺在一个滚动流里，上方保留「上一页/下一页/页码」，
 * 用户也可以自己滚着读；滚动时页码自动跟着当前页走。
 */
function readSavedPage(docId: string): number {
  try {
    const value = Number(sessionStorage.getItem(`zhishi.canvas.reader.page.${docId}`))
    return Number.isFinite(value) && value > 0 ? value : 1
  } catch {
    return 1
  }
}

export const DocPageReader = forwardRef<DocPageReaderHandle, Props>(function DocPageReader(
  { doc, onBack, onToast, onReadingContext, full = false, onMaximize },
  ref,
) {
  const [meta, setMeta] = useState<DocumentContentMeta | null>(null)
  const [pages, setPages] = useState<DocumentPage[]>([])
  const [contents, setContents] = useState<Record<number, string>>({})
  const [page, setPage] = useState(() => readSavedPage(doc.id))
  const [pdfPageText, setPdfPageText] = useState("")
  const [pdfTotal, setPdfTotal] = useState(0)
  const [docxText, setDocxText] = useState("")
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [highlightWord, setHighlightWord] = useState("")
  const [pdfZoom, setPdfZoom] = useState(1)
  const listRef = useRef<HTMLDivElement | null>(null)

  // 离开阅读页时还原画布：和刷题画布一致，否则点「资料」返回后整页还铺着、
  // 用户找不到左侧 Tina。壳层的 onMaximize 可能是内联函数，只读 ref 免得把状态还原掉。
  const onMaximizeRef = useRef(onMaximize)
  useEffect(() => {
    onMaximizeRef.current = onMaximize
  }, [onMaximize])
  useEffect(() => () => onMaximizeRef.current?.(false), [])

  const pdfMode = isPdfMode(meta)
  const docxMode = isDocxMode(meta)
  const total = docxMode
    ? 1
    : pdfMode
      ? Math.max(pdfTotal, meta?.pdf_page_count || 0, 1)
      : Math.max(pages.length, 1)
  const pageNo = Math.min(Math.max(1, page), total)

  useEffect(() => {
    if (loading) return
    try {
      sessionStorage.setItem(`zhishi.canvas.reader.page.${doc.id}`, String(page))
    } catch {
      /* ignore */
    }
  }, [doc.id, loading, page])

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    setPage(readSavedPage(doc.id))
    setContents({})
    setPages([])
    setPdfPageText("")
    setPdfTotal(0)
    setDocxText("")
    setHighlightWord("")
    void Promise.all([
      kbApi.getDocumentPages(doc.id).catch(() => null),
      kbApi.getDocumentContent(doc.id, { metaOnly: true }).catch(() => null),
    ])
      .then(async ([pageRes, contentMeta]) => {
        if (cancelled) return
        setMeta(contentMeta)
        const nextPages = pageRes?.pages ?? []
        setPages(nextPages)
        if (isDocxMode(contentMeta)) {
          // 正文只用于 Tina 的阅读上下文；界面显示 Word 原件（ReadingDocumentPane）
          kbApi
            .getDocumentContent(doc.id)
            .then((full) => { if (!cancelled) setDocxText(full.content || "") })
            .catch(() => {})
          return
        }
        if (isPdfMode(contentMeta)) return
        // 解析稿：把所有页正文取回来连续渲染（数量不大；大书按页摘要占位）
        const entries = await Promise.all(
          nextPages.map(async (item) => {
            try {
              const detail = (await kbApi.getDocumentPage(doc.id, item.page_number)) as DocumentPageDetail
              return [item.page_number, detail.content || item.preview || ""] as const
            } catch {
              return [item.page_number, item.preview || ""] as const
            }
          }),
        )
        if (cancelled) return
        setContents(Object.fromEntries(entries))
      })
      .catch((err) => {
        if (!cancelled) setError(errText(err))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [doc.id])

  const contextText = pdfMode ? pdfPageText : docxMode ? docxText : contents[pageNo] || ""
  useEffect(() => {
    onReadingContext?.({
      docId: doc.id,
      docName: doc.name,
      page: pageNo,
      total,
      text: contextText,
    })
  }, [contextText, doc.id, doc.name, onReadingContext, pageNo, total])

  useEffect(() => () => onReadingContext?.(null), [onReadingContext])

  const scrollToPage = useCallback(
    (target: number) => {
      const section = listRef.current?.querySelector<HTMLElement>(
        `[data-reader-page="${target}"]`,
      )
      section?.scrollIntoView?.({ block: "start", behavior: "smooth" })
    },
    [],
  )

  // 用户自己滚动时，页码跟着当前页更新
  useEffect(() => {
    if (pdfMode || docxMode || pages.length === 0 || !listRef.current) return
    const sections = listRef.current.querySelectorAll<HTMLElement>("[data-reader-page]")
    if (typeof IntersectionObserver === "undefined") return
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((entry) => entry.isIntersecting)
          .sort((a, b) => b.intersectionRatio - a.intersectionRatio)[0]
        if (!visible) return
        const next = Number((visible.target as HTMLElement).dataset.readerPage || 0)
        if (next > 0) setPage(next)
      },
      { root: null, rootMargin: "-18% 0px -55% 0px", threshold: [0.01, 0.2, 0.6] },
    )
    sections.forEach((section) => observer.observe(section))
    return () => observer.disconnect()
  }, [docxMode, pdfMode, pages.length])

  const clampPage = useCallback(
    (next: number) => Math.min(Math.max(1, Math.trunc(next)), total),
    [total],
  )

  useImperativeHandle(
    ref,
    () => ({
      jumpTo: (next: number) => {
        const target = clampPage(next)
        setPage(target)
        if (!pdfMode) scrollToPage(target)
      },
      highlight: (word: string) => {
        const needle = String(word ?? "").trim()
        if (!needle) return
        if (docxMode) {
          onToast("Word 原件用系统阅读视图显示，暂不支持在原件上做文字高亮", "info")
          return
        }
        setHighlightWord(needle)
        if (pdfMode) {
          const found = pages.find((item) => (item.preview || "").includes(needle))
          if (found) setPage(found.page_number)
          else onToast(`原版 PDF 附近没有找到「${needle}」`, "info")
          return
        }
        const found = pages.find((item) =>
          String(contents[item.page_number] || "").includes(needle),
        )
        if (found) {
          setPage(found.page_number)
          window.setTimeout(() => scrollToPage(found.page_number), 60)
        } else {
          onToast(`本资料没有找到「${needle}」`, "info")
        }
      },
    }),
    [clampPage, contents, docxMode, onToast, pages, pdfMode, scrollToPage],
  )

  const makeHighlighted = useCallback(
    (text: string) => {
      if (!highlightWord || !text) return null
      return text.split(new RegExp(`(${escapeRegExp(highlightWord)})`, "gi"))
    },
    [highlightWord],
  )

  const jump = (delta: number) => {
    const target = clampPage(pageNo + delta)
    setPage(target)
    if (!pdfMode) scrollToPage(target)
  }

  /** 原版 PDF 的文字层来自扫描件字体，复制出来可能是乱码；提供 OCR 解析文本复制 */
  const copyPageText = useCallback(async () => {
    let text = docxMode ? docxText : contents[pageNo] || ""
    if (pdfMode && !text) {
      try {
        const detail = (await kbApi.getDocumentPage(doc.id, pageNo)) as DocumentPageDetail
        text = detail.content || ""
      } catch {
        text = ""
      }
    }
    if (!text.trim()) {
      onToast("这一页还没有可复制的解析文本", "info")
      return
    }
    try {
      await navigator.clipboard.writeText(text)
      onToast("已复制本页文字（OCR）", "success")
    } catch {
      onToast("浏览器不允许写剪贴板，请手动选择解析稿复制", "info")
    }
  }, [contents, doc.id, docxMode, docxText, onToast, pageNo, pdfMode])

  return (
    <div className="min-w-0">
      <div className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-2 border-b border-line-soft bg-paper px-3 py-2">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex min-w-0 items-center gap-1 text-caption text-ink-soft transition-colors hover:text-sea"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          <span className="truncate">{doc.name}</span>
        </button>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => setPdfZoom((z) => Math.max(0.5, Math.round((z - 0.25) * 100) / 100))}
            aria-label="缩小 PDF"
            title="缩小 PDF"
            className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-line-soft text-caption text-ink-soft transition-colors hover:border-sea/40"
          >
            −
          </button>
          <button
            type="button"
            onClick={() => setPdfZoom(1)}
            title="适应宽度"
            className="inline-flex h-8 items-center justify-center rounded-md border border-line-soft px-1.5 text-[11px] tabular-nums text-ink-tertiary transition-colors hover:border-sea/40"
          >
            {Math.round(pdfZoom * 100)}%
          </button>
          <button
            type="button"
            onClick={() => setPdfZoom((z) => Math.min(2, Math.round((z + 0.25) * 100) / 100))}
            aria-label="放大 PDF"
            title="放大 PDF"
            className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-line-soft text-caption text-ink-soft transition-colors hover:border-sea/40"
          >
            +
          </button>
          <button
            type="button"
            onClick={() => void copyPageText()}
            title="复制本页显示的文字（OCR 解析文本）"
            className="inline-flex h-8 items-center gap-1 rounded-md border border-line-soft px-2 text-caption text-ink-soft transition-colors hover:border-sea/40"
          >
            <Copy className="h-3.5 w-3.5" />
            复制本页
          </button>
          <button
            type="button"
            onClick={() => jump(-1)}
            disabled={pageNo <= 1}
            aria-label="上一页"
            className="inline-flex h-8 items-center gap-0.5 rounded-md border border-line-soft px-2 text-caption text-ink-soft transition-colors hover:border-sea/40 disabled:opacity-40"
          >
            <ChevronLeft className="h-3.5 w-3.5" />
            上一页
          </button>
          <span className="min-w-[76px] text-center text-caption tabular-nums text-ink-tertiary">
            {pageNo} / {total}
          </span>
          <button
            type="button"
            onClick={() => jump(1)}
            disabled={pageNo >= total}
            aria-label="下一页"
            className="inline-flex h-8 items-center gap-0.5 rounded-md border border-line-soft px-2 text-caption text-ink-soft transition-colors hover:border-sea/40 disabled:opacity-40"
          >
            下一页
            <ChevronRight className="h-3.5 w-3.5" />
          </button>
          {onMaximize && (
            <button
              type="button"
              onClick={() => onMaximize(!full)}
              title={full ? "还原画布" : "放大到整页"}
              aria-label={full ? "还原画布" : "放大到整页"}
              className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-line-soft text-ink-soft transition-colors hover:border-sea/40"
            >
              {full ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
            </button>
          )}
        </div>
      </div>

      {loading ? (
        <div className="flex items-center justify-center gap-2 py-16 text-caption text-ink-tertiary">
          <Loader2 className="h-4 w-4 animate-spin" />
          正在打开资料…
        </div>
      ) : error ? (
        <div className="rounded-xl border border-danger/25 bg-danger-soft px-3 py-3 text-caption text-danger">
          读取失败：{error}
        </div>
      ) : pdfMode ? (
        <PdfReader
          docId={doc.id}
          page={pageNo}
          initialPage={pageNo}
          hideToolbar
          zoom={pdfZoom}
          onPageChange={setPage}
          onPageText={(_page, text) => setPdfPageText(text)}
          onPageCount={setPdfTotal}
        />
      ) : docxMode ? (
        <ReadingDocumentPane docId={doc.id} viewMode="docx" pageList={[]} />
      ) : pages.length === 0 ? (
        <div className="rounded-xl border border-line-soft bg-paper px-4 py-12 text-center text-caption text-ink-tertiary">
          这本资料还没有可读的分页正文（可能还在解析）。
        </div>
      ) : (
        <div ref={listRef} className="space-y-8">
          {pages.map((item) => {
            const text = contents[item.page_number] || item.preview || ""
            const highlighted = makeHighlighted(text)
            return (
              <section
                key={item.page_number}
                data-reader-page={item.page_number}
                className="scroll-mt-14"
              >
                <div className="mb-2 flex items-center justify-between gap-2">
                  <span className="rounded-full bg-paper-2 px-2 py-0.5 text-[11px] text-ink-tertiary">
                    第 {item.page_number} 页
                  </span>
                  {item.title && (
                    <span className="min-w-0 truncate text-small text-ink-soft">{item.title}</span>
                  )}
                </div>
                <div className="rounded-xl border border-line-soft bg-paper p-4 sm:p-5">
                  {highlighted ? (
                    <div className="select-text whitespace-pre-wrap text-body leading-8 text-ink-secondary">
                      {highlighted.map((part, index) =>
                        index % 2 === 1 ? (
                          <mark key={index} className="rounded-[2px] bg-ember-subtle px-0.5 text-ink">
                            {part}
                          </mark>
                        ) : (
                          <span key={index}>{part}</span>
                        ),
                      )}
                    </div>
                  ) : (
                    <DictHover>
                    <MarkdownWithMath
                      dictWords
                      proseClass="prose prose-lg max-w-none prose-p:my-2 prose-headings:text-ink"
                    >
                      {text}
                    </MarkdownWithMath>
                  </DictHover>
                  )}
                </div>
              </section>
            )
          })}
        </div>
      )}
    </div>
  )
})
