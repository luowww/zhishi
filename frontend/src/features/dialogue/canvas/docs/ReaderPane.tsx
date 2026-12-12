import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  FileUp,
  Highlighter,
  Loader2,
  Quote,
  RefreshCw,
  Send,
  Sparkles,
  StickyNote,
  TriangleAlert,
  X,
} from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Progress } from "@/components/ui/progress"
import { Skeleton } from "@/components/ui/skeleton"
import { cn } from "@/lib/utils"
import { DictHover } from "@/components/blocks/DictHover"
import { MarkdownWithMath } from "@/components/blocks/MarkdownWithMath"

import type { DocLite } from "../types"
import {
  formatRelativeTime,
  snippetOf,
  splitHighlight,
  type ReaderSegment,
  type ReaderTip,
} from "./helpers"

type SaveTipPayload = {
  excerpt: string
  note: string
}

type Props = {
  doc: DocLite
  segments: ReaderSegment[]
  index: number
  loading: boolean
  error: string | null
  contentWarning: string | null
  highlightWord: string
  tips: ReaderTip[]
  tipsLoading: boolean
  tipsRemoteFailed: boolean
  isDemo: boolean
  importing: boolean
  onBack: () => void
  onIndexChange: (index: number) => void
  onRetry: () => void
  onImport: () => void
  onClearHighlight: () => void
  onSaveTip: (payload: SaveTipPayload) => Promise<void>
  onAskTina: (question: string, selection?: string) => void
}

const QUICK_ASKS = ["讲讲这一段", "这段的重点是什么", "给我出两道题", "用更简单的例子解释"]

/**
 * 伴读阅读器：上一段 / 下一段、进度、关键词高亮、划词存 tip、问问 Tina。
 *
 * 壳层通过 DocsCanvas 的 ref 调 jumpTo / highlight；本组件只负责「当前段」的展示。
 */
export function ReaderPane({
  doc,
  segments,
  index,
  loading,
  error,
  contentWarning,
  highlightWord,
  tips,
  tipsLoading,
  tipsRemoteFailed,
  isDemo,
  importing,
  onBack,
  onIndexChange,
  onRetry,
  onImport,
  onClearHighlight,
  onSaveTip,
  onAskTina,
}: Props) {
  const contentRef = useRef<HTMLDivElement | null>(null)
  const [selection, setSelection] = useState("")
  const [quoted, setQuoted] = useState("")
  const [composer, setComposer] = useState<{ excerpt: string; note: string } | null>(null)
  const [saving, setSaving] = useState(false)
  const [draft, setDraft] = useState("")
  const [lastAsked, setLastAsked] = useState(false)
  const [tipsExpanded, setTipsExpanded] = useState(true)

  const total = segments.length
  const segment = total > 0 ? segments[Math.min(index, total - 1)] : null
  const progress = total > 0 ? Math.round(((Math.min(index, total - 1) + 1) / total) * 100) : 0
  const parts = useMemo(
    () => splitHighlight(segment?.content ?? "", highlightWord),
    [segment?.content, highlightWord],
  )
  const unsyncedCount = useMemo(() => tips.filter((tip) => !tip.synced).length, [tips])

  useEffect(() => {
    setLastAsked(false)
  }, [index])

  useEffect(() => {
    const node = contentRef.current
    if (!node || loading) return
    // 老浏览器 / jsdom 可能没有 scrollIntoView：没有就安静跳过
    node.scrollIntoView?.({ block: "nearest", behavior: "smooth" })
  }, [index, highlightWord, loading])

  // 键盘 ← → 翻段（输入框里不劫持）
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return
      if (event.altKey || event.ctrlKey || event.metaKey) return
      const target = event.target as HTMLElement | null
      if (target) {
        const tag = target.tagName
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable) {
          return
        }
      }
      if (!total) return
      event.preventDefault()
      if (event.key === "ArrowLeft") onIndexChange(Math.max(0, Math.min(index, total - 1) - 1))
      else onIndexChange(Math.min(total - 1, Math.min(index, total - 1) + 1))
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [index, onIndexChange, total])

  const captureSelection = useCallback(() => {
    const root = contentRef.current
    if (!root) return
    const sel = window.getSelection()
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      setSelection("")
      return
    }
    const text = sel.toString().replace(/\s+/g, " ").trim()
    if (!text) {
      setSelection("")
      return
    }
    const anchor = sel.anchorNode
    const focus = sel.focusNode
    const inside = (node: Node | null) => !!node && (root.contains(node) || node === root)
    if (!anchor || !focus || !inside(anchor) || !inside(focus)) return
    setSelection(text.slice(0, 600))
  }, [])

  const openComposer = useCallback(
    (excerpt?: string) => {
      const text =
        String(excerpt ?? selection ?? "").trim() || snippetOf(segment?.content ?? "", 180)
      if (!text) return
      setComposer({ excerpt: text, note: "" })
    },
    [selection, segment?.content],
  )

  const handleSave = useCallback(async () => {
    if (!composer || saving) return
    setSaving(true)
    try {
      await onSaveTip({ excerpt: composer.excerpt, note: composer.note.trim() })
      setComposer(null)
      setSelection("")
    } finally {
      setSaving(false)
    }
  }, [composer, onSaveTip, saving])

  const ask = useCallback(
    (question: string, selected?: string) => {
      if (!segment) return
      const trimmed = (selected || quoted || "").trim()
      onAskTina(question.trim() || "请讲讲这一段。", trimmed ? trimmed : undefined)
      setDraft("")
      setQuoted("")
      setSelection("")
      setLastAsked(true)
    },
    [onAskTina, quoted, segment],
  )

  const goPrev = () => onIndexChange(Math.max(0, Math.min(index, total - 1) - 1))
  const goNext = () => onIndexChange(Math.min(total - 1, Math.min(index, total - 1) + 1))

  return (
    <div className="animate-page-in">
      <div className="mb-2 flex items-center gap-1.5">
        <Button type="button" variant="ghost" size="sm" onClick={onBack}>
          <ArrowLeft className="h-4 w-4" />
          资料
        </Button>
        <div className="min-w-0 flex-1">
          <div className="truncate text-body font-medium text-ink">{doc.name}</div>
          <div className="truncate text-small text-ink-tertiary">
            {total > 0 ? `第 ${Math.min(index, total - 1) + 1} 段 / 共 ${total} 段` : "正文"}
            {doc.type ? ` · ${doc.type.toUpperCase()}` : ""}
          </div>
        </div>
        {isDemo && <Badge variant="info">演示</Badge>}
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          onClick={onImport}
          disabled={importing}
          title="导入资料库"
          aria-label="导入资料库"
        >
          {importing ? <Loader2 className="h-4 w-4 animate-spin" /> : <FileUp className="h-4 w-4" />}
        </Button>
      </div>

      <div className="mb-3 flex items-center gap-2">
        <Progress value={progress} className="h-1.5 flex-1" />
        <span className="shrink-0 text-small text-ink-tertiary">{progress}%</span>
      </div>

      {contentWarning && !loading && !error && (
        <div className="mb-2 rounded-[4px] border border-info/20 bg-info-soft px-2.5 py-1.5 text-small leading-relaxed text-ink-secondary">
          {contentWarning}
        </div>
      )}

      <div
        ref={contentRef}
        className="rounded-xl border border-line-soft bg-paper p-4"
        onMouseDown={() => setSelection("")}
        onMouseUp={captureSelection}
        onKeyUp={captureSelection}
      >
        {loading ? (
          <div className="space-y-2.5" aria-label="正文加载中">
            <Skeleton className="h-3.5 w-24" />
            <Skeleton className="h-4 w-[92%]" />
            <Skeleton className="h-4 w-[86%]" />
            <Skeleton className="h-4 w-[95%]" />
            <Skeleton className="h-4 w-[64%]" />
            <Skeleton className="h-4 w-[88%]" />
          </div>
        ) : error ? (
          <div className="flex flex-col items-center gap-2 py-7 text-center">
            <TriangleAlert className="h-6 w-6 text-warning" />
            <div className="max-w-sm text-caption leading-relaxed text-ink-secondary">{error}</div>
            <div className="mt-1 flex flex-wrap justify-center gap-2">
              <Button type="button" variant="secondary" size="sm" onClick={onRetry}>
                <RefreshCw className="h-3.5 w-3.5" />
                重试
              </Button>
              <Button type="button" size="sm" onClick={onImport} disabled={importing}>
                {importing ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <FileUp className="h-3.5 w-3.5" />
                )}
                导入资料库
              </Button>
            </div>
          </div>
        ) : segment ? (
          <>
            <div className="mb-2 flex flex-wrap items-center gap-2 text-small text-ink-tertiary">
              <span className="rounded-full bg-paper-2 px-2 py-0.5">
                第 {Math.min(index, total - 1) + 1} 段
              </span>
              {segment.title && (
                <span className="min-w-0 truncate font-medium text-ink-soft">{segment.title}</span>
              )}
              {highlightWord && (
                <span className="ml-auto flex items-center gap-1 text-ember">
                  <Highlighter className="h-3.5 w-3.5" />
                  <span className="max-w-[10rem] truncate">「{highlightWord}」</span>
                  <button
                    type="button"
                    onClick={onClearHighlight}
                    className="rounded-full p-0.5 text-ink-tertiary transition-colors hover:bg-paper-2 hover:text-ink"
                    aria-label="清除高亮"
                    title="清除高亮"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </span>
              )}
            </div>
            <div className="select-text text-body leading-8 text-ink-secondary">
              {!highlightWord ? (
                <DictHover>
                  <MarkdownWithMath dictWords>{segment.content}</MarkdownWithMath>
                </DictHover>
              ) : parts.map((part, i) =>
                part.hit ? (
                  <mark
                    key={i}
                    className="rounded-[2px] bg-ember-subtle px-0.5 text-ink decoration-ember/60"
                  >
                    {part.text}
                  </mark>
                ) : (
                  <span key={i}>{part.text}</span>
                ),
              )}
            </div>
          </>
        ) : (
          <div className="py-8 text-center text-caption text-ink-tertiary">
            没有读到正文（可能还在解析）。稍后重试，或导入资料库。
          </div>
        )}
      </div>

      {selection && !composer && (
        <div className="animate-msg-in mt-2 flex flex-wrap items-center gap-1.5 rounded-xl border border-sea/25 bg-sea-subtle px-2.5 py-2">
          <button
            type="button"
            title="引用到提问"
            aria-label="引用到提问"
            onClick={() => {
              setQuoted(selection)
              setSelection("")
            }}
            className="shrink-0 rounded-md p-0.5 text-sea transition-colors hover:bg-sea/10"
          >
            <Quote className="h-4 w-4" />
          </button>
          <div className="min-w-0 flex-1 truncate text-caption text-ink-secondary">
            已选中 {selection.length} 字：{snippetOf(selection, 36)}
          </div>
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => openComposer(selection)}
            >
              存为 tip
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => ask("请解释我选中的这段。", selection)}
            >
              问 Tina
            </Button>
            <button
              type="button"
              onClick={() => setSelection("")}
              className="rounded-full p-1 text-ink-tertiary transition-colors hover:bg-paper hover:text-ink"
              aria-label="取消选中"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}

      {quoted ? (
        <div className="mt-2 flex items-start gap-2 rounded-lg border-l-2 border-sea/40 bg-sea-subtle/40 px-3 py-2">
          <span className="min-w-0 flex-1 whitespace-pre-wrap text-caption italic leading-5 text-sea">
            “{snippetOf(quoted, 180)}”
          </span>
          <button
            type="button"
            onClick={() => setQuoted("")}
            className="shrink-0 rounded-full p-0.5 text-ink-tertiary hover:bg-paper hover:text-ink"
            aria-label="取消引用"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      ) : null}

      {composer && (
        <div className="mt-2 rounded-xl border border-line-soft bg-surface p-3">
          <div className="flex items-start gap-2">
            <Quote className="mt-0.5 h-3.5 w-3.5 shrink-0 text-sea" />
            <div className="line-clamp-3 min-w-0 flex-1 whitespace-pre-wrap text-caption text-ink-secondary">
              {composer.excerpt}
            </div>
          </div>
          <textarea
            value={composer.note}
            onChange={(event) =>
              setComposer((prev) => (prev ? { ...prev, note: event.target.value } : prev))
            }
            rows={2}
            placeholder="补充你的理解（可选）"
            className="mt-2 w-full resize-none rounded-md border border-line bg-paper px-2.5 py-2 text-caption leading-relaxed text-ink placeholder:text-ink-tertiary focus:border-sea/50 focus:outline-none focus:ring-2 focus:ring-sea/10"
          />
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <span className="mr-auto text-small text-ink-tertiary">
              保存到《{doc.name}》第 {Math.min(index, total - 1) + 1} 段
            </span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setComposer(null)}
              disabled={saving}
            >
              取消
            </Button>
            <Button type="button" size="sm" onClick={() => void handleSave()} disabled={saving}>
              {saving ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <StickyNote className="h-3.5 w-3.5" />
              )}
              保存 tip
            </Button>
          </div>
        </div>
      )}

      <div className="mt-3 flex flex-wrap items-center gap-1.5">
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={goPrev}
          disabled={loading || total === 0 || index <= 0}
        >
          <ChevronLeft className="h-4 w-4" />
          上一段
        </Button>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={goNext}
          disabled={loading || total === 0 || Math.min(index, total - 1) + 1 >= total}
        >
          下一段
          <ChevronRight className="h-4 w-4" />
        </Button>
        <Button
          type="button"
          size="sm"
          onClick={() => openComposer()}
          disabled={loading || !segment}
        >
          <StickyNote className="h-3.5 w-3.5" />
          存 tip
        </Button>
        <span className="ml-auto hidden text-small text-ink-tertiary sm:inline">← → 翻段</span>
      </div>

      <div className="mt-3 rounded-xl border border-line-soft bg-surface p-3">
        <div className="flex items-center gap-1.5 text-caption font-medium text-ink">
          <Sparkles className="h-4 w-4 text-sea" />
          问问 Tina
        </div>
        <div className="mt-1 text-small leading-relaxed text-ink-tertiary">
          会带上《{doc.name}》第 {Math.min(index, total - 1) + 1} 段的正文摘要，回复显示在上方对话里。
        </div>
        <div className="mt-2 flex items-center gap-1.5">
          <input
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault()
                if (segment) ask(draft, selection)
              }
            }}
            placeholder="就这一段提问，例如：这个公式怎么理解？"
            aria-label="问问 Tina"
            className="h-9 min-w-0 flex-1 rounded-full border border-line bg-paper px-3.5 text-caption text-ink placeholder:text-ink-tertiary focus:border-sea/60 focus:outline-none focus:ring-2 focus:ring-sea/10"
          />
          <Button
            type="button"
            size="sm"
            onClick={() => ask(draft, selection)}
            disabled={!segment}
          >
            <Send className="h-3.5 w-3.5" />
            发送
          </Button>
        </div>
        <div className="mt-2 flex flex-wrap gap-1.5">
          {QUICK_ASKS.map((question) => (
            <button
              key={question}
              type="button"
              onClick={() => ask(question)}
              disabled={!segment}
              className="rounded-full border border-line-light bg-paper px-2.5 py-1 text-small text-ink-soft transition-colors hover:border-sea/40 hover:text-sea disabled:opacity-50"
            >
              {question}
            </button>
          ))}
        </div>
        {lastAsked && (
          <div className="animate-msg-in mt-2 flex items-center gap-1 text-small text-sea">
            <Send className="h-3 w-3" />
            已发给 Tina，回复在上方对话区 ↑
          </div>
        )}
      </div>

      <div className="mt-3 rounded-xl border border-line-soft bg-paper">
        <button
          type="button"
          onClick={() => setTipsExpanded((value) => !value)}
          className="flex w-full items-center gap-2 px-3 py-2.5 text-left"
          aria-expanded={tipsExpanded}
        >
          <StickyNote className="h-4 w-4 shrink-0 text-sea" />
          <span className="text-caption font-medium text-ink">Tip 记录</span>
          <Badge variant="neutral">{tips.length}</Badge>
          {unsyncedCount > 0 && <Badge variant="warning">{unsyncedCount} 条未同步</Badge>}
          <ChevronRight
            className={cn(
              "ml-auto h-4 w-4 shrink-0 text-ink-disabled transition-transform",
              tipsExpanded && "rotate-90",
            )}
          />
        </button>
        {tipsExpanded && (
          <div className="border-t border-line-light px-3 py-2.5">
            {isDemo && (
              <div className="mb-2 text-small text-ink-tertiary">
                演示资料：tip 只存在本机，不会同步到笔记。
              </div>
            )}
            {tipsLoading ? (
              <div className="flex items-center justify-center gap-1.5 py-6 text-caption text-ink-tertiary">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                加载 tip…
              </div>
            ) : tips.length === 0 ? (
              <div className="py-6 text-center text-caption leading-relaxed text-ink-tertiary">
                还没有 tip。
                <br />
                选中一段文字，或点「存 tip」记一条。
              </div>
            ) : (
              <ul className="scroll-thin max-h-72 space-y-1.5 overflow-y-auto pr-1">
                {tips.map((tip) => (
                  <li key={tip.id}>
                    <button
                      type="button"
                      onClick={() => {
                        if (tip.page != null) onIndexChange(Math.max(0, tip.page - 1))
                      }}
                      disabled={tip.page == null}
                      className={cn(
                        "w-full rounded-lg border border-line-light bg-surface px-2.5 py-2 text-left transition-colors",
                        tip.page != null
                          ? "hover:border-sea/40 hover:bg-paper"
                          : "cursor-default",
                      )}
                    >
                      <div className="flex items-center gap-1.5 text-small text-ink-tertiary">
                        <span className="rounded-full bg-paper-2 px-1.5 py-0.5">
                          {tip.page != null ? `第 ${tip.page} 段` : "整本"}
                        </span>
                        {!tip.synced && <span className="text-warning">未同步</span>}
                        {tip.createdAt && (
                          <span className="ml-auto">{formatRelativeTime(tip.createdAt)}</span>
                        )}
                      </div>
                      <div className="mt-1 line-clamp-3 whitespace-pre-wrap text-caption leading-relaxed text-ink-secondary">
                        {tip.content || tip.title || "（空 tip）"}
                      </div>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {tipsRemoteFailed && (
              <div className="mt-2 text-small leading-relaxed text-warning">
                笔记接口没连上，当前只显示本地记录。
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
