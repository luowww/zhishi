import { useCallback, useEffect, useState } from "react"
import { useNavigate, useLocation } from "react-router-dom"
import { Folder, Loader2, NotebookPen, Plus, StickyNote } from "lucide-react"
import { AppShell } from "@/components/layout/AppShell"
import { PageHeader } from "@/components/blocks/PageHeader"
import { Button } from "@/components/ui/button"
import { EmptyState } from "@/components/ui/empty-state"
import { SearchInput } from "@/components/ui/search-input"
import { SegmentedTabs } from "@/components/ui/segmented-tabs"
import { notesApi, type NoteFolder, type NoteItem } from "@/lib/api"
import { onPageSynced, usePageSync } from "@/hooks/usePageSync"
import { NoteCard } from "@/components/blocks/NoteCard"
import { TipDeck } from "@/features/notes/TipDeck"
import { cn } from "@/lib/utils"
import type { Note } from "@/types"

const EMBED_LABEL: Record<string, string> = { tip: "tip", question: "题目", material: "材料" }

function toExcerpt(raw: string): string {
  const counts: Record<string, number> = {}
  const text = (raw || "")
    .replace(
      /\[\[\s*(tip|question|material)\s*:\s*[A-Za-z0-9_-]+\s*(?:\|\s*[a-z]+\s*)?\]\]/gi,
      (_m, kind: string) => {
        const k = kind.toLowerCase()
        counts[k] = (counts[k] || 0) + 1
        return " "
      },
    )
    .replace(/[#*`>_-]/g, "")
    .replace(/\s+/g, " ")
    .trim()
  const badges = Object.entries(counts).map(([k, c]) => `${EMBED_LABEL[k] || k}×${c}`)
  const summary = badges.length ? `嵌入 ${badges.join("、")}` : ""
  return [summary, text].filter(Boolean).join(" · ").slice(0, 120)
}

function toNote(n: NoteItem): Note {
  const excerpt = toExcerpt(n.content_md || "")
  return {
    id: n.id,
    title: n.title || "无标题",
    excerpt,
    tags: n.note_type === "report" ? ["学习报告"] : [],
    updatedAt: n.created_at ? formatDate(n.created_at) : "—",
    wordCount: (n.content_md || "").length,
    source: n.note_type === "report" ? "ai" : "manual",
    hasAISummary: n.note_type === "report",
    organized: false,
    isDraft: !!n.is_draft,
    content_md: n.content_md || "",
    document_id: n.document_id ?? undefined,
    note_type: n.note_type,
    created_at: n.created_at,
    page_number: n.page_number ?? undefined,
  }
}

function formatDate(iso?: string): string {
  if (!iso) return "—"
  try {
    const d = new Date(iso)
    return d.toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" })
  } catch {
    return "—"
  }
}

function FolderTab({
  label,
  count,
  active,
  onClick,
}: {
  label: string
  count: number
  active: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "inline-flex items-center gap-2 h-9 px-3 rounded-[10px] text-small whitespace-nowrap transition-fine focus-ring shrink-0",
        active
          ? "bg-black/[0.06] dark:bg-white/[0.08] text-ink font-medium"
          : "text-ink-soft can-hover:hover:bg-black/[0.04] dark:can-hover:hover:bg-white/[0.05] can-hover:hover:text-ink",
      )}
    >
      <Folder className="w-4 h-4" strokeWidth={2} />
      <span className="truncate-1 max-w-[9rem]">{label}</span>
      <span className={cn("text-[11px] tabular-nums", active ? "text-ink-soft" : "text-ink-disabled")}>{count}</span>
    </button>
  )
}

export function NotesPage() {
  const navigate = useNavigate()
  const location = useLocation()
  const [notes, setNotes] = useState<NoteItem[]>([])
  const [tips, setTips] = useState<NoteItem[]>([])
  const [loading, setLoading] = useState(true)
  const [query, setQuery] = useState("")
  const [expanded, setExpanded] = useState(true)
  const [tagFilter, setTagFilter] = useState<string[]>([])
  const [folders, setFolders] = useState<NoteFolder[]>([])
  const [activeFolder, setActiveFolder] = useState("全部")
  const tab = location.hash === "#tips" ? "tips" : "notes"

  const loadNotes = useCallback(() => {
    let cancelled = false
    Promise.allSettled([
      notesApi.list({ limit: 100 }),
      notesApi.listFolders(),
    ]).then(([all, folderRes]) => {
      if (cancelled) return
      const items = all.status === "fulfilled" ? all.value.notes || [] : []
      setTips(items.filter((n) => n.note_type === "tip"))
      setNotes(items.filter((n) => n.note_type !== "tip"))
      if (folderRes.status === "fulfilled") {
        setFolders((folderRes.value.folders || []).filter((f) => f.name !== "tip"))
      }
    }).finally(() => {
      if (!cancelled) setLoading(false)
    })
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => loadNotes(), [loadNotes])

  // 切到笔记页时拉一次云端笔记，拉完刷新列表
  usePageSync(["user_notes"])
  useEffect(() => onPageSynced(() => loadNotes()), [loadNotes])

  const setTab = (next: "notes" | "tips") => {
    navigate({ pathname: "/notes", hash: next === "tips" ? "tips" : "notes" }, { replace: true })
    if (next === "tips") setExpanded(true)
  }

  const tipMatchesFilter = (t: NoteItem) =>
    tagFilter.length === 0 || tagFilter.every((tag) => (t.tags || []).includes(tag))

  const cycle = () => {
    const shown = tips.filter(tipMatchesFilter)
    if (expanded || shown.length < 2) return
    const first = shown[0]
    const restShown = shown.slice(1)
    const hidden = tips.filter((t) => !tipMatchesFilter(t))
    setTips([...restShown, first, ...hidden])
  }

  const stackOn = (id: string) => {
    setTips((prev) => {
      const idx = prev.findIndex((t) => t.id === id)
      if (idx < 0) return prev
      const next = [...prev]
      const [picked] = next.splice(idx, 1)
      return [picked, ...next]
    })
    setExpanded(false)
  }

  const toggleTag = (tag: string) => {
    setTagFilter((prev) =>
      prev.includes(tag) ? prev.filter((t) => t !== tag) : [...prev, tag],
    )
  }

  const filteredNotes = notes.filter((n) => {
    if (activeFolder !== "全部" && (n.folder || "我的笔记") !== activeFolder) return false
    if (query.trim()) {
      return (n.title || "").includes(query) || (n.content_md || "").includes(query)
    }
    return true
  })
  const totalNotes = notes.length
  const tipTags = Array.from(new Set(tips.flatMap((t) => t.tags || [])))
  const shownTips = tips.filter(tipMatchesFilter)

  return (
    <AppShell maxWidth={1180}>
      <PageHeader title="笔记" subtitle="长内容笔记、学习报告与划选 tip 卡片" />

      {/* 固定左锚点分段切换 + 固定右操作位：切换笔记 / tip 时横向与纵向均零跳动 */}
      <div className="flex flex-wrap items-center justify-between gap-3 mb-5 min-h-[40px]">
        <SegmentedTabs
          value={tab}
          onChange={(v) => setTab(v === "tips" ? "tips" : "notes")}
          tabs={[
            { value: "notes", label: `笔记 ${notes.length}` },
            { value: "tips", label: `tip ${tips.length}` },
          ]}
        />
        <div className="flex items-center gap-2 shrink-0 min-h-[36px]">
          {tab === "notes" ? (
            <Button variant="primary" size="sm" onClick={() => navigate("/notes/new")}>
              <Plus className="w-4 h-4" strokeWidth={2} />
              新建笔记
            </Button>
          ) : tips.length > 0 ? (
            <>
              {!expanded && (
                <Button variant="secondary" size="sm" onClick={cycle}>
                  下一张
                </Button>
              )}
              <Button variant="primary" size="sm" onClick={() => setExpanded((v) => !v)}>
                {expanded ? "堆叠翻看" : "全部展开"}
              </Button>
            </>
          ) : null}
        </div>
      </div>

      {loading ? (
        <div className="flex items-center justify-center py-16 text-ink-disabled gap-2">
          <Loader2 className="w-5 h-5 animate-spin" />
          <span>加载中…</span>
        </div>
      ) : tab === "tips" ? (
        <section>
          {tips.length > 0 && tipTags.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 mb-4">
              <button
                type="button"
                onClick={() => setTagFilter([])}
                className={cn(
                  "h-8 px-3 rounded-full border text-caption font-medium transition-fine focus-ring",
                  tagFilter.length === 0
                    ? "border-sea/40 bg-sea-subtle text-sea"
                    : "border-line bg-surface text-ink-soft can-hover:hover:border-line-strong can-hover:hover:text-ink",
                )}
              >
                全部
              </button>
              {tipTags.map((tag) => {
                const on = tagFilter.includes(tag)
                return (
                  <button
                    key={tag}
                    type="button"
                    onClick={() => toggleTag(tag)}
                    className={cn(
                      "h-8 px-3 rounded-full border text-caption font-medium transition-fine focus-ring",
                      on
                        ? "border-sea/40 bg-sea-subtle text-sea"
                        : "border-line bg-surface text-ink-soft can-hover:hover:border-line-strong can-hover:hover:text-ink",
                    )}
                  >
                    {tag}
                  </button>
                )
              })}
            </div>
          )}
          <div className="rounded-2xl border border-line-light bg-surface shadow-card p-5 lg:p-6">
            {tips.length === 0 ? (
              <EmptyState
                icon={StickyNote}
                title="还没有 tip"
                description="划选文字后点 tip，左侧改摘录，右侧选资料和 tag。"
                size="md"
              />
            ) : shownTips.length === 0 ? (
              <EmptyState
                icon={StickyNote}
                title="没有同时带这些 tag 的 tip"
                description="多选是「且」关系：只显示同时包含所选 tag 的卡片。点「全部」清空筛选。"
                size="md"
              />
            ) : (
              <>
                <p className="text-caption text-ink-disabled mb-4 hidden sm:block">
                  {expanded
                    ? "默认展开。点一张进入大卡堆叠，可看完整内容；点空白处或「下一张」翻牌。"
                    : "大卡显示全文。点卡片空白处抽到下一张；「全部展开」回到列表。"}
                </p>
                <TipDeck
                  tips={shownTips}
                  expanded={expanded}
                  onCycle={cycle}
                  onPick={stackOn}
                  onOpen={(id) => navigate(`/notes/${id}`)}
                />
              </>
            )}
          </div>
        </section>
      ) : (
        <section>
          <div className="flex items-center gap-3 mb-4">
            <div className="flex-1 max-w-md">
              <SearchInput placeholder="搜索笔记..." value={query} onChange={(e) => setQuery(e.target.value)} />
            </div>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-[200px_minmax(0,1fr)] gap-5">
            <aside className="md:sticky md:top-20 self-start">
              <div className="flex md:flex-col gap-1.5 overflow-x-auto md:overflow-visible pb-2 md:pb-0">
                <FolderTab
                  label="全部"
                  count={totalNotes}
                  active={activeFolder === "全部"}
                  onClick={() => setActiveFolder("全部")}
                />
                {folders.map((f) => (
                  <FolderTab
                    key={f.name}
                    label={f.name}
                    count={f.count}
                    active={activeFolder === f.name}
                    onClick={() => setActiveFolder(f.name)}
                  />
                ))}
              </div>
            </aside>
            <div className="min-w-0">
              {filteredNotes.length === 0 ? (
                <div className="rounded-2xl border border-line-light bg-surface shadow-card p-5">
                  <EmptyState
                    icon={NotebookPen}
                    title={notes.length === 0 ? "还没有笔记" : "这个文件夹里没有笔记"}
                    description={
                      notes.length === 0
                        ? "点右上角「新建笔记」写第一条吧；学习报告也会归到「学习报告」文件夹。"
                        : "换个文件夹或关键词试试。"
                    }
                    size="lg"
                  />
                </div>
              ) : (
                <div className="rounded-2xl border border-line-light bg-surface shadow-card p-5">
                  <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-4">
                    {filteredNotes.map((n) => (
                      <NoteCard
                        key={n.id}
                        note={toNote(n)}
                        onClick={() => navigate(`/notes/${n.id}`)}
                        className="bg-paper-2/60 border-line-light shadow-none"
                      />
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>
        </section>
      )}
    </AppShell>
  )
}
