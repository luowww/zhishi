import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { useLocation } from "react-router-dom"
import { BookPlus, StickyNote } from "lucide-react"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog"
import { BottomSheet } from "@/components/ui/bottom-sheet"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { documentImageUrl, kbApi, notesApi } from "@/lib/api"
import { lookupDict } from "@/lib/englishDict"
import { addWordToDeck } from "@/lib/englishWordbook"
import { cn } from "@/lib/utils"
import { toast } from "sonner"

const MIN_LEN = 2
const IGNORE = "input, textarea, select, [contenteditable='true'], #app-sidebar, [data-no-tip]"
const SKIP_SANITIZE_SELECTOR = "[data-no-tip], button, svg, input, textarea, select, nav, header, footer"
const REGION_SELECTOR = "main, aside, [role='dialog']"
const NO_DOC_VALUE = "__none__"

const BLOCK_TAGS = new Set([
  "P",
  "DIV",
  "LI",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "TR",
  "SECTION",
  "ARTICLE",
  "BLOCKQUOTE",
  "PRE",
  "UL",
  "OL",
])
const KEEP_TAGS = new Set([
  "P",
  "DIV",
  "SPAN",
  "BR",
  "IMG",
  "STRONG",
  "B",
  "EM",
  "I",
  "U",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "LI",
  "UL",
  "OL",
  "CODE",
  "PRE",
  "BLOCKQUOTE",
  "SUP",
  "SUB",
])

function inferDocId(pathname: string, search: string): string | null {
  const m =
    pathname.match(/\/(?:companion|quiz|knowledge)\/doc\/([^/?#]+)/) ||
    pathname.match(/\/question-gen\/doc\/([^/?#]+)/) ||
    pathname.match(/\/library\/([^/?#]+)/)
  if (m) return decodeURIComponent(m[1])
  const params = new URLSearchParams(search)
  return params.get("document_id") || params.get("doc") || null
}

function closestAttr(node: Node | null, selector: string, attr: string): string | null {
  const el = node instanceof Element ? node : node?.parentElement
  return el?.closest(selector)?.getAttribute(attr) ?? null
}

function buildDefaultTitle(text: string, html: string, page: number | null): string {
  const firstLine = text
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .find(Boolean)
  if (firstLine) {
    const cleaned = firstLine.slice(0, 24).replace(/[·•。，、；;：:,.…\s]+$/, "")
    if (cleaned) return cleaned
  }
  if (page != null) return `第 ${page} 页摘录`
  if (html.includes("<img")) return "图片摘录"
  return "阅读摘录"
}

/** 从 img src 或 markdown 路径解析图床文件名 */
export function tipImageFileName(src: string | null | undefined): string | null {
  if (!src) return null
  try {
    const path = src.startsWith("http") ? new URL(src).pathname : src
    const m = path.match(/\/images\/([^/?#]+)$/i) || path.match(/(?:^|\/)images\/([^/?#]+)$/i)
    if (m) return decodeURIComponent(m[1])
    if (!/[\\/]/.test(src) && /\.(png|jpe?g|gif|webp|bmp)$/i.test(src)) return src
  } catch {
    /* ignore */
  }
  return null
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
}

function plainToHtml(text: string): string {
  const t = text.replace(/\r\n/g, "\n").replace(/\u00a0/g, " ").trim()
  if (!t) return ""
  return `<p>${escapeHtml(t).replace(/\n/g, "<br>")}</p>`
}

function sanitizeFragment(root: ParentNode): string {
  const dest = document.createElement("div")
  const copy = (from: Node, to: HTMLElement) => {
    for (const child of Array.from(from.childNodes)) {
      if (child.nodeType === Node.TEXT_NODE) {
        to.appendChild(document.createTextNode(child.textContent || ""))
        continue
      }
      if (child.nodeType !== Node.ELEMENT_NODE) continue
      const el = child as HTMLElement
      if (el.matches?.(SKIP_SANITIZE_SELECTOR)) continue
      const tag = el.tagName
      if (tag === "IMG") {
        const src = el.getAttribute("src") || (el as HTMLImageElement).currentSrc
        if (!src) continue
        const img = document.createElement("img")
        img.src = src
        img.alt = el.getAttribute("alt") || ""
        to.appendChild(img)
        continue
      }
      if (!KEEP_TAGS.has(tag)) {
        copy(el, to)
        continue
      }
      const next = document.createElement(tag.toLowerCase())
      copy(el, next)
      to.appendChild(next)
    }
  }
  copy(root, dest)
  return dest.innerHTML
}

function rangeToEditorHtml(range: Range): string {
  const html = sanitizeFragment(range.cloneContents())
  const stripped = html.replace(/<br\s*\/?>/gi, "").replace(/&nbsp;/gi, " ").replace(/<[^>]+>/g, "").trim()
  if (html.trim() && stripped) return html
  if (html.includes("<img")) return html
  return plainToHtml(range.toString())
}

function serializeNode(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent || ""
  if (node.nodeType !== Node.ELEMENT_NODE) return ""
  const el = node as HTMLElement
  const tag = el.tagName
  if (tag === "BR") return "\n"
  if (tag === "IMG") {
    const file = tipImageFileName(el.getAttribute("src") || (el as HTMLImageElement).currentSrc)
    return file ? `\n\n![](images/${file})\n\n` : ""
  }
  let inner = ""
  for (const child of Array.from(el.childNodes)) inner += serializeNode(child)
  if (BLOCK_TAGS.has(tag)) return `${inner.replace(/\s+$/, "")}\n\n`
  return inner
}

function htmlToTipMarkdown(html: string): string {
  const root = document.createElement("div")
  root.innerHTML = html
  return serializeNode(root)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

function countVisibleChars(markdown: string): number {
  return markdown.replace(/!\[[^\]]*\]\([^)]+\)/g, "").replace(/\s+/g, "").length
}

/** 不受父组件 tag/资料列表更新影响，避免 React 把 contentEditable 清空。 */
const TipExcerptEditor = memo(function TipExcerptEditor({
  initialHtml,
  onReady,
  onInput,
}: {
  initialHtml: string
  onReady: (el: HTMLDivElement | null) => void
  onInput: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    el.innerHTML = initialHtml
  }, [initialHtml])
  return (
    <div
      ref={(node) => {
        ref.current = node
        onReady(node)
      }}
      contentEditable
      data-no-tip
      suppressContentEditableWarning
      role="textbox"
      aria-multiline="true"
      aria-label="摘录内容"
      onInput={onInput}
      className="ios-scroll min-h-[112px] max-h-[36dvh] w-full overflow-y-auto px-3.5 py-2.5 text-[14px] leading-[1.7] text-ink outline-none whitespace-pre-wrap [&_img]:my-2 [&_img]:max-h-56 [&_img]:max-w-full [&_img]:rounded-md [&_p]:my-1.5 [&_h1]:text-base [&_h2]:text-[15px] [&_li]:my-0.5"
    />
  )
}, (a, b) => a.initialHtml === b.initialHtml)

export function GlobalTipCapture() {
  const location = useLocation()
  const editorRef = useRef<HTMLDivElement>(null)
  const pendingHtmlRef = useRef("")
  const [anchor, setAnchor] = useState<{ html: string; text: string; x: number; y: number; word?: string } | null>(null)
  const [open, setOpen] = useState(false)
  const [mobile, setMobile] = useState(() =>
    typeof window !== "undefined" ? window.matchMedia("(max-width: 767px)").matches : false,
  )
  const [title, setTitle] = useState("")
  const [draftHtml, setDraftHtml] = useState("")
  const [charCount, setCharCount] = useState(0)
  const [saving, setSaving] = useState(false)
  const [docId, setDocId] = useState("")
  const [pageNumber, setPageNumber] = useState<number | null>(null)
  const [docs, setDocs] = useState<Array<{ id: string; name: string }>>([])
  const [knownTags, setKnownTags] = useState<string[]>([])
  const [selectedTags, setSelectedTags] = useState<string[]>([])
  const [tagDraft, setTagDraft] = useState("")
  const [canSave, setCanSave] = useState(false)

  useEffect(() => {
    const mq = window.matchMedia("(max-width: 767px)")
    const update = () => setMobile(mq.matches)
    update()
    mq.addEventListener("change", update)
    return () => mq.removeEventListener("change", update)
  }, [])

  const resetForm = () => {
    setTitle("")
    setDraftHtml("")
    setCharCount(0)
    setSelectedTags([])
    setTagDraft("")
    setCanSave(false)
    pendingHtmlRef.current = ""
    if (editorRef.current) editorRef.current.innerHTML = ""
  }

  const openEditor = (html: string, text: string, page: number | null = pageNumber) => {
    const next = html.trim() || plainToHtml(text)
    const md = htmlToTipMarkdown(next)
    pendingHtmlRef.current = next
    setDraftHtml(next)
    setCharCount(countVisibleChars(md))
    setCanSave(Boolean(md))
    setTitle(buildDefaultTitle(text, next, page))
    setOpen(true)
    setAnchor(null)
  }

  useEffect(() => {
    let showTimer: number | null = null

    const hide = () => {
      if (!open) setAnchor(null)
    }

    const clearShowTimer = () => {
      if (showTimer != null) {
        window.clearTimeout(showTimer)
        showTimer = null
      }
    }

    const maybeShow = () => {
      if (open) return
      const sel = window.getSelection()
      if (!sel || sel.isCollapsed || !sel.rangeCount) {
        hide()
        return
      }
      const anchorEl = sel.anchorNode instanceof Element ? sel.anchorNode : sel.anchorNode?.parentElement
      const focusEl = sel.focusNode instanceof Element ? sel.focusNode : sel.focusNode?.parentElement
      if (!anchorEl || anchorEl.closest(IGNORE) || focusEl?.closest(IGNORE)) {
        hide()
        return
      }
      // 防止跨主画布与侧边栏拖拽把界面标题/图例杂讯一起抓入摘录
      const anchorRegion = anchorEl.closest(REGION_SELECTOR)
      const focusRegion = focusEl?.closest(REGION_SELECTOR)
      if (anchorRegion && focusRegion && anchorRegion !== focusRegion) {
        hide()
        return
      }
      const text = sel.toString().replace(/\u00a0/g, " ").replace(/\r\n/g, "\n").trim()
      const range = sel.getRangeAt(0)
      const inPdfTextLayer = Boolean(anchorEl.closest("[data-pdf-text-layer]"))
      const html = inPdfTextLayer ? plainToHtml(text) : rangeToEditorHtml(range)
      const sanitizedText = htmlToTipMarkdown(html)
      if (sanitizedText.length < MIN_LEN && !html.includes("<img")) {
        hide()
        return
      }
      const rect = range.getBoundingClientRect()
      if (!rect || (rect.width === 0 && rect.height === 0)) {
        hide()
        return
      }
      const pageRaw = closestAttr(sel.anchorNode, "[data-page]", "data-page") ?? closestAttr(sel.focusNode, "[data-page]", "data-page")
      const fromDom = closestAttr(sel.anchorNode, "[data-tip-doc]", "data-tip-doc") ?? closestAttr(sel.focusNode, "[data-tip-doc]", "data-tip-doc")
      setPageNumber(pageRaw && Number.isFinite(Number(pageRaw)) ? Number(pageRaw) : null)
      setDocId(fromDom || inferDocId(location.pathname, location.search) || "")
      setAnchor({
        html,
        text: sanitizedText || text,
        x: Math.min(Math.max(rect.left + rect.width / 2, 80), window.innerWidth - 80),
        y: Math.min(Math.max(rect.bottom + 8, 8), window.innerHeight - 56),
      })
    }

    const scheduleShow = (delayMs: number) => {
      clearShowTimer()
      showTimer = window.setTimeout(() => {
        showTimer = null
        maybeShow()
      }, delayMs)
    }

    const onSelectionChange = () => {
      if (open) return
      const sel = window.getSelection()
      if (!sel || sel.isCollapsed || !sel.rangeCount) {
        scheduleShow(120)
        return
      }
      scheduleShow(320)
    }

    const onPointerUp = (e: PointerEvent) => {
      if (e.pointerType === "touch" || e.pointerType === "pen") {
        scheduleShow(360)
      }
    }

    const onPointerDown = (e: PointerEvent) => {
      const t = e.target as HTMLElement | null
      if (t?.closest("[data-tip-fab], [data-tip-dialog]")) return
      const img = t?.closest?.("img") as HTMLImageElement | null
      if (img?.closest("[data-tip-doc]") && !img.closest(IGNORE)) {
        if (e.pointerType === "mouse") e.preventDefault()
        return
      }
      window.setTimeout(() => {
        if (!window.getSelection()?.toString().trim()) hide()
      }, 0)
    }

    const onImgClick = (e: MouseEvent) => {
      if (open) return
      const t = e.target as HTMLElement | null
      const img = t?.closest?.("img") as HTMLImageElement | null
      if (!img || !img.closest("[data-tip-doc]") || img.closest(IGNORE)) return
      const file = tipImageFileName(img.getAttribute("src") || img.currentSrc)
      if (!file) return
      e.preventDefault()
      e.stopPropagation()
      clearShowTimer()
      window.getSelection()?.removeAllRanges()
      const pageRaw = closestAttr(img, "[data-page]", "data-page")
      const fromDom = closestAttr(img, "[data-tip-doc]", "data-tip-doc")
      const page = pageRaw && Number.isFinite(Number(pageRaw)) ? Number(pageRaw) : null
      const linked = fromDom || inferDocId(location.pathname, location.search) || ""
      setPageNumber(page)
      setDocId(linked)
      const src = linked ? documentImageUrl(linked, file) : img.currentSrc || img.src
      openEditor(`<p><img src="${escapeHtml(src)}" alt=""></p>`, "", page)
    }

    const onMouseUp = () => scheduleShow(0)
    const onKeyUp = () => scheduleShow(0)

    document.addEventListener("mouseup", onMouseUp)
    document.addEventListener("keyup", onKeyUp)
    document.addEventListener("pointerup", onPointerUp)
    document.addEventListener("selectionchange", onSelectionChange)
    document.addEventListener("pointerdown", onPointerDown)
    document.addEventListener("click", onImgClick, true)
    document.addEventListener("scroll", hide, true)
    return () => {
      clearShowTimer()
      document.removeEventListener("mouseup", onMouseUp)
      document.removeEventListener("keyup", onKeyUp)
      document.removeEventListener("pointerup", onPointerUp)
      document.removeEventListener("selectionchange", onSelectionChange)
      document.removeEventListener("pointerdown", onPointerDown)
      document.removeEventListener("click", onImgClick, true)
      document.removeEventListener("scroll", hide, true)
    }
  }, [open, location.pathname, location.search])

  useEffect(() => {
    if (!open) return
    kbApi
      .listDocuments(1, 100)
      .then((res) => {
        const raw = res?.documents || res?.data || []
        setDocs(
          (Array.isArray(raw) ? raw : [])
            .map((d: { id?: string; name?: string; display_name?: string }) => ({
              id: String(d.id || ""),
              name: String(d.name || d.display_name || "未命名资料"),
            }))
            .filter((d: { id: string }) => d.id),
        )
      })
      .catch(() => setDocs([]))
    notesApi
      .listTipTags()
      .then((res) => setKnownTags(res.tags || []))
      .catch(() => setKnownTags([]))
  }, [open])

  const chipTags = useMemo(() => {
    const seen = new Set<string>()
    const out: string[] = []
    for (const t of [...selectedTags, ...knownTags]) {
      const name = t.trim()
      if (!name || seen.has(name)) continue
      seen.add(name)
      out.push(name)
    }
    return out
  }, [knownTags, selectedTags])

  const addDraftTag = () => {
    const name = tagDraft.trim().replace(/^[#＃]/, "")
    if (!name) return
    setSelectedTags((prev) => (prev.includes(name) ? prev : [...prev, name]))
    setTagDraft("")
  }

  const bodyFromEditor = () => htmlToTipMarkdown(editorRef.current?.innerHTML || draftHtml)

  const handleSave = async () => {
    const body = bodyFromEditor()
    if (!body || saving) return
    setSaving(true)
    try {
      await notesApi.saveTip({
        document_id: docId || null,
        page_number: pageNumber,
        title:
          title.trim() ||
          (pageNumber != null ? `第 ${pageNumber} 页摘录` : body.replace(/!\[[^\]]*\]\([^)]+\)/g, "").trim().slice(0, 24) || "图片摘录"),
        content: body,
        tags: selectedTags,
      })
      toast.success("已保存阅读摘录")
      setOpen(false)
      setAnchor(null)
      resetForm()
      window.getSelection()?.removeAllRanges()
    } catch {
      toast.error("这段摘录暂时没存上，再试一次")
    } finally {
      setSaving(false)
    }
  }

  const saveAnchorWord = async () => {
    const word = anchor?.word?.trim()
    if (!word) return
    const entry = await lookupDict(word)
    const meanings = (entry.meanings || []).filter(Boolean)
    if (meanings.length === 0) {
      toast.error("没有查到释义，暂不能加入词表")
      return
    }
    const result = await addWordToDeck({
      word,
      phonetic: entry.phonetic,
      meanings,
    })
    if (!result.ok) {
      toast.error(result.error || "加入词表失败")
      return
    }
    toast.success(`已加入「${result.deckTitle || "我的词表"}」`)
    setAnchor(null)
    window.getSelection()?.removeAllRanges()
  }

  const handleOpenChange = (v: boolean) => {
    setOpen(v)
    if (!v) {
      setAnchor(null)
      resetForm()
    }
  }

  const activeDocName = docs.find((d) => d.id === docId)?.name

  const formBody = (
    <div
      className="space-y-4"
      onKeyDown={(e) => {
        if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && canSave && !saving) {
          e.preventDefault()
          void handleSave()
        }
      }}
    >
      <div>
        <label htmlFor="tip-capture-title" className="mb-1.5 block text-[12.5px] font-medium text-ink-soft">
          标题
        </label>
        <Input
          id="tip-capture-title"
          type="text"
          value={title}
          maxLength={40}
          placeholder="给这条摘录起个名字"
          onChange={(e) => setTitle(e.target.value)}
          className="h-9 bg-surface text-[14px]"
        />
      </div>

      <div>
        <div className="mb-1.5 flex items-center justify-between gap-2">
          <span className="text-[12.5px] font-medium text-ink-soft">摘录内容</span>
          <span className="text-[11.5px] tabular-nums text-ink-disabled">{charCount} 字</span>
        </div>
        <div className="overflow-hidden rounded-lg border border-line-light bg-paper-2/60 transition-[border-color,box-shadow] [transition-duration:var(--dur-micro)] focus-within:border-sea-bright/60 focus-within:ring-2 focus-within:ring-sea-bright/15">
          {open ? (
            <TipExcerptEditor
              initialHtml={pendingHtmlRef.current || draftHtml}
              onReady={(el) => {
                editorRef.current = el
              }}
              onInput={() => {
                const md = htmlToTipMarkdown(editorRef.current?.innerHTML || "")
                setCharCount(countVisibleChars(md))
                setCanSave(Boolean(md))
              }}
            />
          ) : null}
        </div>
      </div>

      <div>
        <div className="mb-1.5 flex items-center justify-between gap-2">
          <label htmlFor="tip-capture-doc" className="text-[12.5px] font-medium text-ink-soft">
            关联资料
          </label>
          {pageNumber != null && (
            <span className="text-[11.5px] tabular-nums text-ink-disabled">第 {pageNumber} 页</span>
          )}
        </div>
        <Select
          value={docId || NO_DOC_VALUE}
          onValueChange={(value) => setDocId(value === NO_DOC_VALUE ? "" : value)}
        >
          <SelectTrigger id="tip-capture-doc" className="h-9 w-full bg-surface text-[13.5px]">
            <SelectValue placeholder="不关联资料" />
          </SelectTrigger>
          <SelectContent position="popper" className="z-[95]">
            <SelectItem value={NO_DOC_VALUE}>不关联资料</SelectItem>
            {docs.map((d) => (
              <SelectItem key={d.id} value={d.id}>
                {d.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <div>
        <label htmlFor="tip-capture-tag" className="mb-1.5 block text-[12.5px] font-medium text-ink-soft">
          标签
        </label>
        <div className="flex items-center gap-2">
          <Input
            id="tip-capture-tag"
            type="text"
            value={tagDraft}
            onChange={(e) => setTagDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault()
                addDraftTag()
              }
            }}
            placeholder="输入标签，按回车添加"
            className="h-9 flex-1 bg-surface text-[13.5px]"
          />
          <Button type="button" variant="secondary" size="sm" onClick={addDraftTag} disabled={!tagDraft.trim()}>
            添加
          </Button>
        </div>
        {chipTags.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-1.5">
            {chipTags.map((tag) => {
              const on = selectedTags.includes(tag)
              return (
                <button
                  key={tag}
                  type="button"
                  aria-pressed={on}
                  onClick={() =>
                    setSelectedTags((prev) =>
                      on ? prev.filter((t) => t !== tag) : [...prev, tag],
                    )
                  }
                  className={cn(
                    "h-7 rounded-full border px-2.5 text-[11.5px] font-medium transition-colors",
                    on
                      ? "border-sea/35 bg-sea-subtle text-sea"
                      : "border-line bg-surface text-ink-soft can-hover:hover:border-sea/40 can-hover:hover:text-sea",
                  )}
                >
                  {tag}
                </button>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )

  const footer = (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="hidden text-[12px] text-ink-disabled sm:inline">
        保存至「笔记」· Ctrl+Enter
      </span>
      <div className="flex flex-1 items-center justify-end gap-2 sm:flex-none">
        <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={() => handleOpenChange(false)}>
          取消
        </Button>
        <Button type="button" size="sm" onClick={() => void handleSave()} disabled={!canSave || saving}>
          {saving ? "保存中…" : "保存摘录"}
        </Button>
      </div>
    </div>
  )

  return (
    <>
      {anchor && !open && (
        <div
          className="fixed z-[70] flex items-center gap-1.5"
          style={{ left: anchor.x, top: anchor.y, transform: "translateX(-50%)" }}
        >
          <button
            type="button"
            data-tip-fab
            onPointerDown={(e) => e.preventDefault()}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => openEditor(anchor.html, anchor.text)}
            className="inline-flex min-h-9 min-w-9 touch-manipulation items-center gap-1.5 rounded-full bg-action px-3.5 text-caption font-medium text-action-foreground shadow-float transition-[transform,background-color,border-color,color] [transition-duration:var(--dur-micro)] ease-out-snappy can-hover:hover:bg-action-hover active:scale-95 max-lg:min-h-11 max-lg:min-w-11"
          >
            <StickyNote className="h-3.5 w-3.5" strokeWidth={2} />
            摘录
          </button>
          {anchor.word ? (
            <button
              type="button"
              onPointerDown={(e) => e.preventDefault()}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => void saveAnchorWord()}
              className="inline-flex min-h-9 touch-manipulation items-center gap-1.5 rounded-full border border-sea/30 bg-paper px-3 text-caption font-medium text-sea shadow-float transition-[transform,background-color,border-color,color] [transition-duration:var(--dur-micro)] ease-out-snappy can-hover:hover:bg-sea-subtle active:scale-95 max-lg:min-h-11"
            >
              <BookPlus className="h-3.5 w-3.5" strokeWidth={2} />
              词表
            </button>
          ) : null}
        </div>
      )}

      {mobile ? (
        <BottomSheet
          open={open}
          onClose={() => handleOpenChange(false)}
          title="保存摘录"
          subtitle={activeDocName ? `来自《${activeDocName}》` : undefined}
        >
          <div data-tip-dialog className="pb-2">
            {formBody}
            <div className="mt-4 border-t border-line-light pt-3">{footer}</div>
          </div>
        </BottomSheet>
      ) : (
        <Dialog open={open} onOpenChange={handleOpenChange}>
          <DialogContent
            data-tip-dialog
            showCloseButton
            overlayClassName="z-[80]"
            onOpenAutoFocus={(e) => e.preventDefault()}
            className="z-[80] flex max-h-[82dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-[540px]"
          >
            <div className="shrink-0 border-b border-line-light px-6 py-4 pr-12">
              <DialogTitle>保存摘录</DialogTitle>
              <DialogDescription className={activeDocName ? "mt-1 text-[12.5px]" : "sr-only"}>
                {activeDocName ? `来自《${activeDocName}》` : "整理摘录标题、内容与标签后保存到笔记"}
              </DialogDescription>
            </div>

            <div className="ios-scroll min-h-0 flex-1 overflow-y-auto px-6 py-4">
              {formBody}
            </div>

            <div className="shrink-0 border-t border-line-light px-6 py-3.5">
              {footer}
            </div>
          </DialogContent>
        </Dialog>
      )}
    </>
  )
}
