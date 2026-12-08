import { createPortal } from "react-dom"
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react"
import {
  BookOpenCheck,
  ChevronLeft,
  ChevronRight,
  FileText,
  Loader2,
  X,
} from "lucide-react"

import { MarkdownWithMath } from "@/components/blocks/MarkdownWithMath"
import { PdfReader } from "@/components/blocks/PdfReader"
import { Button } from "@/components/ui/button"
import type { ReadingContext } from "../types"

export type LocalPreviewHandle = {
  jumpTo: (page: number) => void
  highlight: (word: string) => void
}

type Props = {
  file: File
  importing: boolean
  onImport: (file: File) => void
  onClose: () => void
  onReadingContext?: (context: ReadingContext | null) => void
}

function extOf(name: string): string {
  return name.split(".").pop()?.toLowerCase() ?? ""
}

function splitIntoPages(text: string): string[] {
  const source = (text || "").replace(/\r\n/g, "\n").trim()
  if (!source) return [""]
  const headingSplit = source
    .split(/\n(?=#{1,3}\s)/)
    .map((part) => part.trim())
    .filter(Boolean)
  if (headingSplit.length > 1) return headingSplit
  const paragraphs = source.split(/\n{2,}/)
  const pages: string[] = []
  let current = ""
  for (const paragraph of paragraphs) {
    if (current && current.length + paragraph.length > 2200) {
      pages.push(current.trim())
      current = ""
    }
    current += (current ? "\n\n" : "") + paragraph
  }
  if (current.trim()) pages.push(current.trim())
  return pages.length > 0 ? pages : [source]
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/** 上传前预览：先在浏览器里读本地文件；可以自由滚动，也保留上一页/下一页/页码 */
export const LocalPreviewPane = forwardRef<LocalPreviewHandle, Props>(function LocalPreviewPane(
  { file, importing, onImport, onClose, onReadingContext },
  ref,
) {
  const ext = extOf(file.name)
  const isPdf = ext === "pdf"
  const isImage = ["png", "jpg", "jpeg", "webp", "bmp", "gif"].includes(ext)
  const isDocx = ext === "docx" || ext === "doc"
  const [fileUrl, setFileUrl] = useState<string>("")
  const [pages, setPages] = useState<string[]>([])
  const [docxHtml, setDocxHtml] = useState("")
  const [docxText, setDocxText] = useState("")
  const [pdfPageText, setPdfPageText] = useState("")
  const [pdfTotal, setPdfTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [loading, setLoading] = useState(!isPdf && !isImage)
  const [error, setError] = useState<string | null>(null)
  const [highlightWord, setHighlightWord] = useState("")
  const [pdfZoom, setPdfZoom] = useState(1)
  const [askOpen, setAskOpen] = useState(true)
  const listRef = useRef<HTMLDivElement | null>(null)
  const total = isPdf ? Math.max(1, pdfTotal) : isDocx ? 1 : Math.max(1, pages.length)
  const pageNo = Math.min(Math.max(1, page), Math.max(1, total))

  useEffect(() => {
    let cancelled = false
    setError(null)
    setPage(1)
    setPages([])
    setPdfTotal(0)
    setLoading(!isPdf && !isImage)
    setHighlightWord("")
    if (isImage) {
      const objectUrl = URL.createObjectURL(file)
      setFileUrl(objectUrl)
      return () => URL.revokeObjectURL(objectUrl)
    }
    if (isPdf) return
    const load = async () => {
      try {
        if (ext === "docx" || ext === "doc") {
          const mammoth = (await import("mammoth")).default
          const buffer = await file.arrayBuffer()
          const result = await mammoth.convertToHtml({ arrayBuffer: buffer })
          const html = result.value || ""
          const text = new DOMParser().parseFromString(html, "text/html").body.textContent || ""
          if (!cancelled) {
            setDocxHtml(html)
            setDocxText(text)
            setPages([text])
          }
        } else if (["md", "markdown", "txt", "text"].includes(ext) || file.type.startsWith("text/")) {
          const text = await file.text()
          if (!cancelled) setPages(splitIntoPages(text))
        } else {
          if (!cancelled) setPages([`（暂不支持直接在预览里渲染 .${ext}，可以先加入资料库后阅读）`])
        }
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : "读取文件失败")
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    void load()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file, ext, isImage, isPdf])

  useEffect(() => {
    if (!isPdf) return
    const url = URL.createObjectURL(file)
    setFileUrl(url)
    return () => URL.revokeObjectURL(url)
  }, [file, isPdf])

  const contextText = isPdf ? pdfPageText : isDocx ? docxText : pages[pageNo - 1] || ""
  useEffect(() => {
    onReadingContext?.({
      docName: file.name,
      page: pageNo,
      total: Math.max(1, total),
      text: contextText,
    })
  }, [contextText, file.name, pageNo, total, onReadingContext])

  useEffect(() => () => onReadingContext?.(null), [onReadingContext])

  const scrollToPage = useCallback((target: number) => {
    const section = listRef.current?.querySelector<HTMLElement>(`[data-preview-page="${target}"]`)
    section?.scrollIntoView?.({ block: "start", behavior: "smooth" })
  }, [])

  // 自由滚动时页码跟随当前页
  useEffect(() => {
    if (isPdf || pages.length === 0 || !listRef.current) return
    const sections = listRef.current.querySelectorAll<HTMLElement>("[data-preview-page]")
    if (typeof IntersectionObserver === "undefined") return
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((entry) => entry.isIntersecting)
          .sort((a, b) => b.intersectionRatio - a.intersectionRatio)[0]
        if (!visible) return
        const next = Number((visible.target as HTMLElement).dataset.previewPage || 0)
        if (next > 0) setPage(next)
      },
      { root: null, rootMargin: "-18% 0px -55% 0px", threshold: [0.01, 0.2, 0.6] },
    )
    sections.forEach((section) => observer.observe(section))
    return () => observer.disconnect()
  }, [isPdf, pages.length])

  const jumpTo = useCallback(
    (next: number) => {
      const target = Math.min(Math.max(1, Math.trunc(next)), Math.max(1, total))
      setPage(target)
      if (!isPdf) scrollToPage(target)
    },
    [isPdf, scrollToPage, total],
  )

  useImperativeHandle(
    ref,
    () => ({
      jumpTo,
      highlight: (word: string) => {
        const needle = String(word ?? "").trim()
        if (!needle) return
        setHighlightWord(needle)
        const found = pages.findIndex((text) => text.includes(needle))
        if (found >= 0) {
          setPage(found + 1)
          window.setTimeout(() => scrollToPage(found + 1), 60)
        }
      },
    }),
    [jumpTo, pages, scrollToPage],
  )

  const jump = (delta: number) => jumpTo(pageNo + delta)

  const highlightedFor = (text: string) => {
    if (!highlightWord || !text) return null
    return text.split(new RegExp(`(${escapeRegExp(highlightWord)})`, "gi"))
  }

  return (
    <div className="min-w-0 px-3 py-2">
      {askOpen &&
        createPortal(
          <div className="fixed inset-0 z-[80] flex items-center justify-center bg-ink/25 p-4 backdrop-blur-[2px]">
            <div
              role="dialog"
              aria-modal="true"
              aria-label="是否加入资料库"
              className="w-full max-w-sm animate-panel-in rounded-2xl border border-line bg-paper p-5 shadow-lg"
            >
              <div className="flex items-center gap-2 text-card-title font-semibold text-ink">
                <BookOpenCheck className="h-4 w-4 text-sea" />
                要把这本书加入资料库吗？
              </div>
              <p className="mt-2 text-caption leading-relaxed text-ink-secondary">
                《{file.name}》现在只在本地预览。加入资料库后，Tina 才能检索全文、出题、保存阅读进度。
              </p>
              <div className="mt-4 flex justify-end gap-2">
                <Button variant="secondary" size="sm" onClick={() => setAskOpen(false)}>
                  先读一读
                </Button>
                <Button
                  size="sm"
                  onClick={() => {
                    setAskOpen(false)
                    onImport(file)
                  }}
                  disabled={importing}
                >
                  {importing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                  加入资料库
                </Button>
              </div>
            </div>
          </div>,
          document.body,
        )}

      <div className="mb-3 rounded-xl border border-ember/25 bg-ember-subtle/50 px-3 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1 rounded-full bg-paper px-2 py-0.5 text-[11px] font-medium text-ember">
            <BookOpenCheck className="h-3.5 w-3.5" />
            预览中 · 未加入资料库
          </span>
          <span className="min-w-0 flex-1 truncate text-caption text-ink-secondary">
            {file.name} · 先读一读；确认要 Tina 能检索、出题，再加入资料库
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button size="sm" onClick={() => onImport(file)} disabled={importing}>
              {importing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
              {importing ? "加入中…" : "加入资料库"}
            </Button>
            <Button variant="ghost" size="sm" onClick={onClose} disabled={importing}>
              <X className="h-3.5 w-3.5" />
              关闭预览
            </Button>
          </div>
        </div>
      </div>

      <div className="sticky top-0 z-10 mb-2 flex items-center justify-between gap-2 border-b border-line-soft bg-paper/95 py-2 backdrop-blur">
        <span className="inline-flex items-center gap-1 text-caption text-ink-tertiary">
          <FileText className="h-3.5 w-3.5" />
          {pageNo} / {total} 页
        </span>
        <div className="flex items-center gap-1">
          {isPdf && (
            <>
              <button
                type="button"
                onClick={() => setPdfZoom((z) => Math.max(0.5, Math.round((z - 0.25) * 100) / 100))}
                aria-label="缩小 PDF"
                className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-line-soft text-caption text-ink-soft"
              >
                −
              </button>
              <button
                type="button"
                onClick={() => setPdfZoom(1)}
                title="适应宽度"
                className="inline-flex h-8 items-center rounded-md border border-line-soft px-1.5 text-[11px] tabular-nums text-ink-tertiary"
              >
                {Math.round(pdfZoom * 100)}%
              </button>
              <button
                type="button"
                onClick={() => setPdfZoom((z) => Math.min(2, Math.round((z + 0.25) * 100) / 100))}
                aria-label="放大 PDF"
                className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-line-soft text-caption text-ink-soft"
              >
                +
              </button>
            </>
          )}
          <button
            type="button"
            onClick={() => jump(-1)}
            disabled={pageNo <= 1}
            aria-label="上一页"
            className="inline-flex h-8 items-center gap-0.5 rounded-md border border-line-soft px-2 text-caption text-ink-soft disabled:opacity-40"
          >
            <ChevronLeft className="h-3.5 w-3.5" />
            上一页
          </button>
          <button
            type="button"
            onClick={() => jump(1)}
            disabled={pageNo >= total}
            aria-label="下一页"
            className="inline-flex h-8 items-center gap-0.5 rounded-md border border-line-soft px-2 text-caption text-ink-soft disabled:opacity-40"
          >
            下一页
            <ChevronRight className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {loading ? (
        <div className="flex items-center justify-center gap-2 py-16 text-caption text-ink-tertiary">
          <Loader2 className="h-4 w-4 animate-spin" />
          正在读取本地文件…
        </div>
      ) : error ? (
        <div className="rounded-xl border border-danger/25 bg-danger-soft px-3 py-3 text-caption text-danger">
          预览失败：{error}
        </div>
      ) : isPdf && fileUrl ? (
        <PdfReader
          fileUrl={fileUrl}
          page={pageNo}
          hideToolbar
          zoom={pdfZoom}
          onPageChange={setPage}
          onPageText={(_page, text) => setPdfPageText(text)}
          onPageCount={setPdfTotal}
        />
      ) : isImage && fileUrl ? (
        <div className="rounded-xl border border-line-soft bg-paper p-3">
          <img src={fileUrl} alt={file.name} className="mx-auto max-h-[70vh] w-auto max-w-full rounded" />
        </div>
      ) : isDocx && docxHtml ? (
        <div
          className="reading-docx prose prose-lg max-w-none rounded-xl border border-line-soft bg-paper p-4 text-ink sm:p-5"
          dangerouslySetInnerHTML={{ __html: docxHtml }}
        />
      ) : (
        <div ref={listRef} className="space-y-8">
          {pages.map((text, index) => {
            const highlighted = highlightedFor(text)
            return (
              <section
                key={index}
                data-preview-page={index + 1}
                className="scroll-mt-14"
              >
                <div className="mb-2 flex items-center gap-2">
                  <span className="rounded-full bg-paper-2 px-2 py-0.5 text-[11px] text-ink-tertiary">
                    第 {index + 1} 页
                  </span>
                </div>
                <div className="rounded-xl border border-line-soft bg-paper p-4 sm:p-5">
                  {highlighted ? (
                    <div className="select-text whitespace-pre-wrap text-body leading-8 text-ink-secondary">
                      {highlighted.map((part, partIndex) =>
                        partIndex % 2 === 1 ? (
                          <mark key={partIndex} className="rounded-[2px] bg-ember-subtle px-0.5 text-ink">
                            {part}
                          </mark>
                        ) : (
                          <span key={partIndex}>{part}</span>
                        ),
                      )}
                    </div>
                  ) : (
                    <MarkdownWithMath proseClass="prose prose-lg max-w-none prose-p:my-2">
                      {text}
                    </MarkdownWithMath>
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

export default LocalPreviewPane
