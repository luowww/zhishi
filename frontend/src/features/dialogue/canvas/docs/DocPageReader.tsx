import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react"
import { ArrowLeft, ChevronLeft, ChevronRight, Loader2, Search } from "lucide-react"

import { MarkdownWithMath } from "@/components/blocks/MarkdownWithMath"
import { PdfReader } from "@/components/blocks/PdfReader"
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
}

function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isPdfMode(meta: DocumentContentMeta | null): boolean {
  if (!meta) return false
  if (meta.preview_mode === "pdf") return true
  const type = String(meta.file_type || "").toLowerCase()
  return type === "pdf" && Boolean(meta.has_raw_file) && !meta.is_scanned_pdf
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/** 一页一页地读资料；Tina 指令可跳页/高亮 */
export const DocPageReader = forwardRef<DocPageReaderHandle, Props>(function DocPageReader(
  { doc, onBack, onToast, onReadingContext },
  ref,
) {
  const [meta, setMeta] = useState<DocumentContentMeta | null>(null)
  const [pages, setPages] = useState<DocumentPage[]>([])
  const [page, setPage] = useState(1)
  const [detail, setDetail] = useState<DocumentPageDetail | null>(null)
  const [pdfPageText, setPdfPageText] = useState("")
  const [pagesLoading, setPagesLoading] = useState(true)
  const [pageLoading, setPageLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [highlightWord, setHighlightWord] = useState("")
  const pendingRef = useRef<{ jump?: number; highlight?: string }>({})

  const pdfMode = isPdfMode(meta)
  const total = Math.max(pages.length, meta?.pdf_page_count || 0, 1)
  const pageNo = Math.min(Math.max(1, page), total)

  // 载入页清单 + 内容元信息
  useEffect(() => {
    let cancelled = false
    setPagesLoading(true)
    setError(null)
    setPage(1)
    setDetail(null)
    setHighlightWord("")
    void Promise.all([
      kbApi.getDocumentPages(doc.id).catch(() => null),
      kbApi.getDocumentContent(doc.id, { metaOnly: true }).catch(() => null),
    ])
      .then(([pageRes, contentMeta]) => {
        if (cancelled) return
        setPages(pageRes?.pages ?? [])
        setMeta(contentMeta)
        const pending = pendingRef.current
        pendingRef.current = {}
        if (pending.jump) setPage(Math.max(1, Math.trunc(pending.jump)))
        if (pending.highlight) setHighlightWord(pending.highlight)
      })
      .catch((err) => {
        if (!cancelled) setError(errText(err))
      })
      .finally(() => {
        if (!cancelled) setPagesLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [doc.id])

  // 解析稿：逐页拉正文（PDF 原版由 PdfReader 自己读）
  useEffect(() => {
    if (pdfMode || pages.length === 0) return
    let cancelled = false
    setPageLoading(true)
    kbApi
      .getDocumentPage(doc.id, pageNo)
      .then((next) => {
        if (!cancelled) setDetail(next)
      })
      .catch(() => {
        if (!cancelled) setDetail(null)
      })
      .finally(() => {
        if (!cancelled) setPageLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [doc.id, pageNo, pdfMode, pages.length])

  // 把「当前页 + 正文」交给壳层，左侧 Tina 提问时自动带上
  useEffect(() => {
    const text = pdfMode ? pdfPageText : detail?.content || ""
    onReadingContext?.({
      docId: doc.id,
      docName: doc.name,
      page: pageNo,
      total,
      text,
    })
  }, [detail?.content, doc.id, doc.name, onReadingContext, pageNo, pdfMode, pdfPageText, total])

  useEffect(() => {
    return () => onReadingContext?.(null)
  }, [onReadingContext])

  const clampPage = useCallback(
    (next: number) => Math.min(Math.max(1, Math.trunc(next)), total),
    [total],
  )

  useImperativeHandle(
    ref,
    () => ({
      jumpTo: (next: number) => {
        const target = clampPage(next)
        if (pdfMode) {
          setPage(target)
          return
        }
        if (pages.length === 0) {
          pendingRef.current.jump = target
          return
        }
        setPage(target)
      },
      highlight: (word: string) => {
        const needle = String(word ?? "").trim()
        if (!needle) return
        setHighlightWord(needle)
        if (pdfMode) {
          // PDF 原版：按页摘要找一次，找到就翻页（原版文字高亮交给浏览器文本层，不强行上色）
          const found = pages.find((item) => (item.preview || "").includes(needle))
          if (found) setPage(found.page_number)
          else onToast(`原版 PDF 第 ${pageNo} 页附近没有找到「${needle}」`, "info")
          return
        }
        if (detail?.content?.includes(needle)) return
        const found = pages.find((item) => (item.preview || "").includes(needle))
        if (found) setPage(found.page_number)
        else onToast(`本资料没有找到「${needle}」`, "info")
      },
    }),
    [clampPage, detail?.content, onToast, pageNo, pages, pdfMode],
  )

  const highlighted = useMemo(() => {
    const text = detail?.content || ""
    if (!highlightWord || !text) return null
    const re = new RegExp(`(${escapeRegExp(highlightWord)})`, "gi")
    return text.split(re)
  }, [detail?.content, highlightWord])

  const jump = (delta: number) => setPage((prev) => clampPage(prev + delta))

  return (
    <div className="min-w-0">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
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
            onClick={() => jump(-1)}
            disabled={pageNo <= 1}
            aria-label="上一页"
            className="inline-flex h-8 items-center gap-0.5 rounded-md border border-line-soft px-2 text-caption text-ink-soft transition-colors hover:border-sea/40 disabled:opacity-40"
          >
            <ChevronLeft className="h-3.5 w-3.5" />
            上一页
          </button>
          <span className="min-w-[72px] text-center text-caption tabular-nums text-ink-tertiary">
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
        </div>
      </div>

      {pagesLoading ? (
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
          onPageChange={setPage}
          onPageText={(_page, text) => setPdfPageText(text)}
        />
      ) : pages.length === 0 ? (
        <div className="rounded-xl border border-line-soft bg-paper px-4 py-12 text-center text-caption text-ink-tertiary">
          这本资料还没有可读的分页正文（可能还在解析）。
        </div>
      ) : (
        <div className="rounded-xl border border-line-soft bg-paper p-4 sm:p-5">
          <div className="mb-2 flex items-center justify-between gap-2 text-small text-ink-tertiary">
            <span className="truncate">
              {detail?.title || pages.find((item) => item.page_number === pageNo)?.title || `第 ${pageNo} 页`}
            </span>
            {highlightWord && (
              <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-ember-subtle px-2 py-0.5 text-[11px] text-ember">
                <Search className="h-3 w-3" />
                {highlightWord}
              </span>
            )}
          </div>
          {pageLoading ? (
            <div className="flex items-center gap-2 py-10 text-caption text-ink-tertiary">
              <Loader2 className="h-4 w-4 animate-spin" />
              正在读第 {pageNo} 页…
            </div>
          ) : highlighted ? (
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
            <MarkdownWithMath proseClass="prose prose-lg max-w-none prose-p:my-2 prose-headings:text-ink">
              {detail?.content || ""}
            </MarkdownWithMath>
          )}
        </div>
      )}
    </div>
  )
})
