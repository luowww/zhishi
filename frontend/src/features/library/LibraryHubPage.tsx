import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type MouseEvent } from "react"
import { Link, useNavigate, useSearchParams } from "react-router-dom"
import {
  BookOpen, ChevronRight, FileText, FolderOpen, FolderPlus, History, Library,
  Loader2, MoreHorizontal, Network, Play, Plus, RotateCw, Trash2,
} from "lucide-react"
import { toast } from "sonner"
import { AppShell } from "@/components/layout/AppShell"
import { InsetGroup, InsetRow } from "@/components/blocks/InsetGroup"
import { PageHeader } from "@/components/blocks/PageHeader"
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { BottomSheet } from "@/components/ui/bottom-sheet"
import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { SearchInput } from "@/components/ui/search-input"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { examPaperApi, type ExamPaperSummary } from "@/features/exam-papers/examPaperApi"
import { listPendingUploads, removePendingUploadsByName, subscribePendingUploads } from "@/features/knowledge-base/pendingUploads"
import { QuestionGenJobsBanner } from "@/features/quiz/QuestionGenJobsBanner"
import { planMetaLine, planStage, planTitle, STAGE_LABEL } from "@/features/study/studyPlanDisplay"
import type { StudyPlanListItem } from "@/features/study/types"
import { useKbDocuments } from "@/hooks/useKbDocuments"
import { onPageSynced, usePageSync } from "@/hooks/usePageSync"
import { analyticsApi, kbApi, questionsApi, quizApi, storageApi, studyPlanApi, type StorageItem } from "@/lib/api"
import { formatLearnerDate } from "@/lib/formatLearnerDate"
import { mapKbDocument } from "@/lib/mapKbDocument"
import { cn } from "@/lib/utils"
import type { DocumentGroupItem, DocumentProgress, KbCollection, KnowledgeDoc, QuestionGenJob } from "@/types"
import { PublicLibraryShelf } from "./PublicLibraryShelf"

const FILTERS = ["全部", "教材讲义", "真题试卷", "正在学习", "公开资料"] as const
type LibraryFilter = (typeof FILTERS)[number]
type LibraryDocument = KnowledgeDoc & { isExam: boolean; paperTitle?: string }
type RowAction = "actions" | "delete" | "reparse"
type Panel = { kind: "create" } | { kind: RowAction; doc: LibraryDocument }

const SYNC_TABLES = [
  "kb_collections", "documents", "document_segments", "chapter_study_plans", "chapter_study_plan_progress",
]
const CLOUD_LABELS = { local: "", cloud_only: "仅云端", synced: "已同步", paused: "暂停同步" }
const POLL_MS = 2500
const TOUCH_TARGET = "min-h-[44px] min-w-[44px] md:min-h-0 md:min-w-0"
const ELEVATED_DIALOG = "rounded-xl border-0 bg-surface-elevated shadow-float"

// 模板 B 的同一条内容流在移动端用 InsetGroup，桌面端只保留行间发丝线。
const RESPONSIVE_LIST =
  "md:[&>div:last-child]:overflow-visible md:[&>div:last-child]:rounded-none md:[&>div:last-child]:border-0 md:[&>div:last-child]:bg-transparent"
const PILL = "shrink-0 rounded-full border border-line-light px-3.5 text-[13px] whitespace-nowrap transition-colors focus-ring md:h-8"
const ROW_LINK = "flex min-h-[54px] min-w-0 flex-1 items-center gap-3 px-4 py-2.5 text-left focus-ring active:bg-hover-soft md:px-3"

function documentLinks(doc: LibraryDocument) {
  const id = encodeURIComponent(doc.id)
  if (doc.isExam) return [{ label: "开始作答", to: `/exam-papers/${id}`, icon: Play }]
  return [
    { label: "打开工作台", to: `/study/workspace/${id}`, icon: BookOpen },
    { label: "伴读", to: `/companion/doc/${id}`, icon: BookOpen },
    { label: "章节导图", to: `/study/graph?doc=${id}`, icon: Network },
    { label: "去刷题", to: `/quiz/doc/${id}`, icon: Play },
  ]
}

function documentStatus(doc: LibraryDocument, stats?: DocumentProgress, generating = false) {
  if (doc.ocr_status === "processing" || (doc.status === "processing" && doc.is_scanned_pdf)) {
    const progress = doc.ocr_total_pages ? ` ${doc.ocr_current_page ?? 0}/${doc.ocr_total_pages} 页` : ""
    return `OCR 识别中${progress} · 正在将扫描页转成可检索文本`
  }
  if (doc.status === "processing") return "后台解析中…"
  if (doc.status === "failed") return "解析失败"
  if (doc.status === "blocked") return "等待解析"
  if (doc.isExam) return "真题试卷"
  if (generating || doc.question_gen_status === "processing") return "出题中"
  if (doc.question_gen_status === "failed") return "出题失败"
  if (doc.material_kind_status === "pending") return doc.material_kind_error || "资料类型识别待补"
  const kind = doc.material_kind_title || (doc.pdf_page_count ? "讲义" : "私有资料")
  const pages = doc.pdf_page_count ? ` · ${doc.pdf_page_count} 页` : ""
  return `${kind}${pages}${stats?.question_total || doc.question_gen_status === "completed" ? " · 可刷题" : ""}`
}

function PlanRows({ plans }: { plans: StudyPlanListItem[] }) {
  const navigate = useNavigate()
  return plans.map((plan) => (
    <InsetRow
      key={plan.id}
      title={planTitle(plan)}
      subtitle={planMetaLine(plan)}
      leading={<BookOpen aria-hidden className="size-4 text-sea" />}
      trailing={<span className="text-caption text-ink-soft">{STAGE_LABEL[planStage(plan)]}</span>}
      onClick={() => navigate(`/study/chapter/${encodeURIComponent(plan.id)}`, { state: { from: "study" } })}
      className="tabular-nums md:rounded-sm md:px-3"
    />
  ))
}

function DocumentRow({
  doc, stats, cloudState, generating, onOpen,
}: {
  doc: LibraryDocument
  stats?: DocumentProgress
  cloudState?: StorageItem["state"]
  generating: boolean
  onOpen: (kind: RowAction, doc: LibraryDocument, trigger: HTMLButtonElement | null) => void
}) {
  const moreRef = useRef<HTMLButtonElement>(null)
  const links = documentLinks(doc)
  const name = doc.paperTitle || doc.name
  const status = documentStatus(doc, stats, generating)
  const updatedLabel = formatLearnerDate(doc.updatedAt, new Date())
  const storageLabel = cloudState ? CLOUD_LABELS[cloudState] : ""
  const Icon = doc.isExam ? Library : FileText

  return (
    <div className="group flex items-center md:rounded-sm md:hover:bg-hover-soft">
      <Link to={links[0].to} className={ROW_LINK}>
        <span className="grid size-9 shrink-0 place-items-center rounded-[11px] bg-surface-subtle text-sea">
          <Icon aria-hidden className="size-4" />
        </span>
        <span className="min-w-0">
          <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className="min-w-0 truncate text-[15.5px] font-medium text-ink md:text-[14px]">{name}</span>
            {doc.public_item_id && (
              <span className="rounded-full bg-sea-subtle px-2 py-0.5 text-caption text-sea">官方</span>
            )}
            {storageLabel && (
              <span className="rounded-full bg-surface-subtle px-2 py-0.5 text-caption text-ink-soft">{storageLabel}</span>
            )}
          </span>
          <span className="mt-0.5 block text-[13px] text-ink-soft tabular-nums md:text-caption" title={status}>
            {status}
            {doc.paperTitle && doc.paperTitle !== doc.name && ` · ${doc.name}`}
            {stats && ` · 题数 ${stats.question_total} · 已答 ${stats.answered_count}`}
            {!!stats?.wrong_count && ` · 错 ${stats.wrong_count}`}
            {!!stats?.unknown_count && ` · 不会 ${stats.unknown_count}`}
          </span>
        </span>
      </Link>
      <button
        type="button"
        aria-label={`更多操作：${name}`}
        aria-haspopup="dialog"
        onClick={(event) => onOpen("actions", doc, event.currentTarget)}
        className="mr-1 grid min-h-[44px] min-w-[44px] shrink-0 place-items-center rounded-full text-ink-soft focus-ring active:bg-hover-soft md:hidden"
      >
        <MoreHorizontal aria-hidden className="size-5" />
      </button>
      <div className="hidden shrink-0 items-center gap-2 pr-2 md:flex">
        {updatedLabel !== "—" && <span className="hidden whitespace-nowrap text-caption text-ink-disabled tabular-nums lg:inline">{updatedLabel}</span>}
        <div className="flex shrink-0 items-center gap-1 transition-opacity can-hover:opacity-0 can-hover:group-hover:opacity-100 group-focus-within:opacity-100">
          {(doc.isExam ? links : links.slice(1)).map(({ label, to }) => (
            <Button key={to} asChild variant={label === "伴读" ? "soft" : "ghost"} size="sm">
              <Link to={to}>{label}</Link>
            </Button>
          ))}
        </div>
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <Button ref={moreRef} type="button" variant="ghost" size="icon-sm" aria-label={`更多操作：${name}`}>
              <MoreHorizontal aria-hidden />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="z-[60] rounded-md border-line bg-surface-elevated shadow-float">
            {links.map(({ label, to, icon: ActionIcon }) => (
              <DropdownMenuItem key={to} asChild>
                <Link to={to}><ActionIcon aria-hidden />{label}</Link>
              </DropdownMenuItem>
            ))}
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => onOpen("reparse", doc, moreRef.current)}>
              <RotateCw aria-hidden />重新解析
            </DropdownMenuItem>
            <DropdownMenuItem variant="destructive" onSelect={() => onOpen("delete", doc, moreRef.current)}>
              <Trash2 aria-hidden />删除
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  )
}

export function LibraryHubPage() {
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const searchRef = useRef<HTMLInputElement>(null)
  const returnFocusRef = useRef<HTMLButtonElement | null>(null)
  const {
    collections, documents, loadingCollections, loadingDocuments, refreshDocuments,
    selectedCollectionId, setSelectedCollectionId,
  } = useKbDocuments({ preferZone: "study", ungroupedOnly: true })
  const [syncedCollections, setSyncedCollections] = useState<KbCollection[] | null>(null)
  const [groupList, setGroupList] = useState<{ collectionId: string; groups: DocumentGroupItem[] } | null>(null)
  const [papers, setPapers] = useState<ExamPaperSummary[]>([])
  const [paperDocs, setPaperDocs] = useState<{ scope: string; docs: KnowledgeDoc[] } | null>(null)
  const [pendingUploads, setPendingUploads] = useState(listPendingUploads)
  const [jobs, setJobs] = useState<QuestionGenJob[]>([])
  const [cloudStates, setCloudStates] = useState<Record<string, StorageItem["state"]>>({})
  const [stats, setStats] = useState<Record<string, DocumentProgress>>({})
  const [ongoingCount, setOngoingCount] = useState(0)
  const [plans, setPlans] = useState<StudyPlanListItem[]>([])
  const [planError, setPlanError] = useState<string | null>(null)
  const [reloadVersion, setReloadVersion] = useState(0)
  const [statsVersion, setStatsVersion] = useState(0)
  const [deletedIds, setDeletedIds] = useState<Set<string>>(() => new Set())
  const [materialFilter, setMaterialFilter] = useState<Exclude<LibraryFilter, "真题试卷" | "公开资料">>("全部")
  const tab = searchParams.get("tab")
  const isPublicView = tab === "public"
  const filter: LibraryFilter = isPublicView ? "公开资料" : tab === "papers" ? "真题试卷" : tab === "studying" ? "正在学习" : materialFilter
  const [query, setQuery] = useState("")
  const [showAllPlans, setShowAllPlans] = useState(false)
  const [panel, setPanel] = useState<Panel | null>(null)
  const [groupName, setGroupName] = useState("")
  const [forceOcr, setForceOcr] = useState(false)
  const [saving, setSaving] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)

  const visibleCollections = useMemo(
    () => (syncedCollections ?? collections).filter((collection) => collection.zone !== "life"),
    [syncedCollections, collections],
  )
  const hasSelectedCollection = visibleCollections.some((collection) => collection.id === selectedCollectionId)

  const refreshCollections = useCallback(async () => {
    try {
      const { collections: next } = await kbApi.listCollections()
      setSyncedCollections(next ?? [])
    } catch {
      /* 瞬时失败保留当前分区列表 */
    }
  }, [])

  const refreshAfterPublicChange = useCallback(() => {
    void refreshDocuments(true)
    setReloadVersion((version) => version + 1)
    void refreshCollections()
  }, [refreshDocuments, refreshCollections])

  useEffect(() => {
    if (!loadingCollections && !hasSelectedCollection) {
      setSelectedCollectionId(visibleCollections[0]?.id ?? "")
    }
  }, [loadingCollections, hasSelectedCollection, visibleCollections, setSelectedCollectionId])

  useEffect(() => {
    if (searchParams.get("focus") !== "search") return
    searchRef.current?.focus()
    const next = new URLSearchParams(searchParams)
    next.delete("focus")
    setSearchParams(next, { replace: true })
  }, [searchParams, setSearchParams])

  usePageSync(SYNC_TABLES)
  useEffect(() => {
    const unsubscribe = onPageSynced(({ tables }) => {
      if (!tables.some((table) => SYNC_TABLES.includes(table))) return
      void refreshDocuments(true)
      setReloadVersion((version) => version + 1)
      if (tables.includes("kb_collections")) void refreshCollections()
    })
    return () => {
      unsubscribe()
    }
  }, [refreshDocuments, refreshCollections])

  useEffect(() => {
    const update = () => setPendingUploads(listPendingUploads())
    const unsubscribe = subscribePendingUploads(update)
    update()
    return unsubscribe
  }, [])

  const hasOcrPoll = Boolean(selectedCollectionId && documents.some((doc) => doc.ocr_status === "processing"))
  const needsDocPoll =
    !hasOcrPoll &&
    (pendingUploads.length > 0 ||
      jobs.length > 0 ||
      documents.some((doc) => doc.status === "processing" || doc.question_gen_status === "processing"))
  useEffect(() => {
    if (!needsDocPoll) return
    let inFlight = false
    const timer = window.setInterval(async () => {
      if (inFlight) return
      inFlight = true
      try {
        await refreshDocuments(true)
      } catch {
        /* 后台轮询瞬时错误不中断界面 */
      } finally {
        inFlight = false
      }
    }, POLL_MS)
    return () => window.clearInterval(timer)
  }, [needsDocPoll, refreshDocuments])

  const pollPapers = filter === "真题试卷" || pendingUploads.length > 0
  useEffect(() => {
    let active = true
    let inFlight = false
    const load = async () => {
      if (inFlight) return
      inFlight = true
      const result = await examPaperApi.list().catch(() => null)
      inFlight = false
      if (active && result) setPapers(result.papers ?? [])
    }
    void load()
    const timer = pollPapers ? window.setInterval(load, 3000) : undefined
    return () => {
      active = false
      window.clearInterval(timer)
    }
  }, [pollPapers, reloadVersion])

  useEffect(() => {
    if (!hasSelectedCollection) return
    let active = true
    void kbApi.listGroups(selectedCollectionId).then(({ groups }) => {
      if (active) setGroupList({ collectionId: selectedCollectionId, groups: groups ?? [] })
    }).catch(() => {})
    return () => { active = false }
  }, [hasSelectedCollection, selectedCollectionId, reloadVersion])

  useEffect(() => {
    let active = true
    setPlanError(null)
    void studyPlanApi.list().then(({ plans }) => {
      if (active) setPlans(plans ?? [])
    }).catch((error: unknown) => {
      if (active) setPlanError(error instanceof Error ? error.message : "学习记录加载失败")
    })
    return () => { active = false }
  }, [reloadVersion])

  useEffect(() => {
    let active = true
    void analyticsApi.getStats().catch(() => null).then((result) => {
      if (active && result) {
        setStats(Object.fromEntries((result.document_progress ?? []).map((progress) => [progress.document_id, progress])))
      }
    })
    void storageApi.items().then(({ items }) => {
      if (active) setCloudStates(Object.fromEntries((items ?? []).map((item) => [item.id, item.state])))
    }).catch(() => {})
    void quizApi.listActiveSessions().then(({ sessions }) => {
      if (active) setOngoingCount((sessions ?? []).length)
    }).catch(() => {})
    return () => { active = false }
  }, [reloadVersion, statsVersion])

  useEffect(() => {
    let active = true
    let inFlight = false
    let previousIds = new Set<string>()
    const load = async () => {
      if (inFlight) return
      inFlight = true
      const result = await questionsApi.listJobs().catch(() => null)
      inFlight = false
      if (!active || !result) return
      const next = result.jobs ?? []
      const nextIds = new Set(next.map((job) => job.id))
      if ([...previousIds].some((id) => !nextIds.has(id))) {
        setStatsVersion((version) => version + 1)
      }
      previousIds = nextIds
      setJobs(next)
    }
    void load()
    const timer = window.setInterval(load, POLL_MS)
    return () => {
      active = false
      window.clearInterval(timer)
    }
  }, [])

  const paperByDoc = useMemo(
    () => new Map(papers.map((paper) => [paper.document_id || paper.id, paper])),
    [papers],
  )
  const examDocIds = useMemo(() => new Set(paperByDoc.keys()), [paperByDoc])
  const loading = loadingCollections || loadingDocuments
  const docIds = new Set(documents.map((doc) => doc.id))
  const missingPaperIds = filter === "真题试卷" && !loading && (!selectedCollectionId || hasSelectedCollection)
    ? JSON.stringify([...examDocIds].filter((id) => !docIds.has(id) && !deletedIds.has(id)).sort())
    : "[]"
  const paperScope = JSON.stringify([selectedCollectionId, missingPaperIds])

  // 独立试卷列表还可能包含入组或排在未入组列表首屏之外的试卷。用同分区的资料核实其归属。
  useEffect(() => {
    const missing = new Set<string>(JSON.parse(missingPaperIds))
    if (missing.size === 0) return
    let active = true
    const load = async () => {
      const docs: KnowledgeDoc[] = []
      const limit = 50
      for (let page = 1; active && missing.size > 0; page++) {
        const result = await kbApi.listDocuments(page, limit, undefined, {
          zone: "study",
        }).catch(() => null)
        if (!active || !result) break
        const items = (result.documents ?? []) as Record<string, unknown>[]
        for (const item of items) {
          if (item.zone === "life" || !missing.delete(String(item.id))) continue
          docs.push(mapKbDocument(item))
        }
        if (items.length < limit || (typeof result.total === "number" && page * limit >= result.total)) break
      }
      if (active) setPaperDocs({ scope: paperScope, docs })
    }
    void load()
    return () => { active = false }
  }, [missingPaperIds, paperScope, selectedCollectionId, reloadVersion])

  const libraryDocs = useMemo(
    () => documents.filter((doc) => doc.zone !== "life" && !deletedIds.has(doc.id)).map((doc) => ({
      ...doc,
      isExam: doc.material_kind === "exam_paper" || examDocIds.has(doc.id),
      paperTitle: paperByDoc.get(doc.id)?.title,
    })),
    [documents, deletedIds, examDocIds, paperByDoc],
  )
  const supplementaryPapers = useMemo(
    () => paperDocs?.scope === paperScope
      ? paperDocs.docs.map((doc) => ({ ...doc, isExam: true, paperTitle: paperByDoc.get(doc.id)?.title }))
      : [],
    [paperDocs, paperScope, paperByDoc],
  )

  useEffect(() => {
    const names = new Set([...libraryDocs, ...supplementaryPapers]
      .filter((doc) => doc.isExam || (doc.status !== "processing" && doc.status !== "pending"))
      .flatMap((doc) => [doc.name.trim(), doc.paperTitle?.trim()]))
    const replaced = pendingUploads.filter((upload) => names.has(upload.name.trim()))
    if (replaced.length > 0) {
      removePendingUploadsByName(replaced.map((upload) => upload.name))
      setStatsVersion((version) => version + 1)
    }
  }, [libraryDocs, supplementaryPapers, pendingUploads])

  const { activePlans, finishedPlans } = useMemo(() => {
    const currentDocIds = new Set(libraryDocs.filter((doc) => !doc.isExam).map((doc) => doc.id))
    const latest = new Map<string, StudyPlanListItem>()
    const updatedAt = (plan: StudyPlanListItem) => Date.parse(plan.updated_at ?? "") || 0
    for (const plan of plans) {
      if (!currentDocIds.has(plan.document_id)) continue
      const key = JSON.stringify([plan.document_id, plan.chapter_title ?? ""])
      const previous = latest.get(key)
      if (!previous || updatedAt(plan) > updatedAt(previous)) latest.set(key, plan)
    }
    const sorted = [...latest.values()].sort((a, b) => updatedAt(b) - updatedAt(a))
    return {
      activePlans: sorted.filter((plan) => ["active", "generating"].includes(planStage(plan))),
      finishedPlans: sorted.filter((plan) => planStage(plan) === "completed"),
    }
  }, [libraryDocs, plans])

  const search = query.trim().toLowerCase()
  const activeDocIds = new Set(activePlans.map((plan) => plan.document_id))
  const filteredDocs = [...libraryDocs, ...supplementaryPapers].filter((doc) => {
    if (filter === "真题试卷" && !doc.isExam) return false
    if (filter === "教材讲义" && doc.isExam) return false
    if (filter === "正在学习" && !activeDocIds.has(doc.id)) return false
    return !search || doc.name.toLowerCase().includes(search) || doc.paperTitle?.toLowerCase().includes(search)
  })
  const groups = filter === "全部" || filter === "教材讲义"
    ? (groupList?.collectionId === selectedCollectionId ? groupList.groups : []).filter(
        (group) => !search || group.name.toLowerCase().includes(search),
      )
    : []
  const visibleDocNames = new Set(filteredDocs.flatMap((doc) => [doc.name.trim(), doc.paperTitle?.trim()]))
  const visibleUploads = filter === "正在学习"
    ? []
    : pendingUploads.filter((upload) => !visibleDocNames.has(upload.name.trim()) && (!search || upload.name.toLowerCase().includes(search)))
  const jobDocIds = new Set(jobs.map((job) => job.document_id))

  function changeFilter(nextFilter: LibraryFilter) {
    if (nextFilter !== "真题试卷" && nextFilter !== "公开资料") setMaterialFilter(nextFilter)
    if (nextFilter === filter) return
    const next = new URLSearchParams(searchParams)
    if (nextFilter === "真题试卷") next.set("tab", "papers")
    else if (nextFilter === "正在学习") next.set("tab", "studying")
    else if (nextFilter === "公开资料") next.set("tab", "public")
    else next.delete("tab")
    setSearchParams(next, { replace: true })
  }

  function openPanel(next: Panel, trigger: HTMLButtonElement | null) {
    returnFocusRef.current = trigger
    setActionError(null)
    setGroupName("")
    setForceOcr(false)
    setPanel(next)
  }

  function restoreFocus(event?: Event) {
    event?.preventDefault()
    const trigger = returnFocusRef.current
    if (trigger?.isConnected) trigger.focus()
    else searchRef.current?.focus()
  }

  async function save(event: FormEvent | MouseEvent) {
    event.preventDefault()
    if (!panel || panel.kind === "actions" || saving) return
    const name = groupName.trim()
    if (panel.kind === "create" && (!name || !hasSelectedCollection)) return
    setSaving(true)
    setActionError(null)
    try {
      if (panel.kind === "create") {
        const group = await kbApi.createGroup({ name, collection_id: selectedCollectionId })
        setPanel(null)
        toast.success("已创建资料组")
        navigate(`/quiz/group/${encodeURIComponent(group.id)}`)
      } else {
        if (panel.kind === "delete") {
          await kbApi.deleteDocument(panel.doc.id)
          setDeletedIds((ids) => new Set(ids).add(panel.doc.id))
        } else {
          await kbApi.reparseDocument(panel.doc.id, forceOcr)
          toast.success("已开始重新解析")
        }
        setPanel(null)
        void refreshDocuments(true)
        setReloadVersion((version) => version + 1)
      }
    } catch (error) {
      const fallback = panel.kind === "create" ? "创建资料组失败" : panel.kind === "delete" ? "删除失败" : "触发重新解析失败"
      setActionError(error instanceof Error ? error.message : fallback)
    } finally {
      setSaving(false)
    }
  }

  const createOpen = panel?.kind === "create"
  const reparseOpen = panel?.kind === "reparse"
  const panelDoc = panel && panel.kind !== "create" ? panel.doc : null
  const panelName = panelDoc?.paperTitle || panelDoc?.name

  return (
    <AppShell maxWidth={1020} mobileSurface="grouped">
      <div className="space-y-4 md:space-y-5 md:py-4">
        <PageHeader title="资料" className="mb-0 items-start max-sm:flex-row max-sm:items-center max-sm:justify-between [&_h1]:text-[30px] md:[&_h1]:text-[26px]">
          <Button asChild variant="ghost" size="sm" className={TOUCH_TARGET}>
            <Link to="/study/graph"><Network aria-hidden />章节导图</Link>
          </Button>
          <Button asChild size="sm" className={TOUCH_TARGET}>
            <Link to="/knowledge/upload" aria-label="导入资料"><Plus aria-hidden />导入</Link>
          </Button>
        </PageHeader>

        <div className="flex flex-wrap items-center gap-2">
          <div className="w-full md:mr-auto md:w-auto">
            <SearchInput
              ref={searchRef}
              aria-label="搜索资料"
              placeholder={isPublicView ? "搜索公开资料…" : "搜索讲义、真题…"}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>
          <Button asChild variant="ghost" size="sm" className={cn(TOUCH_TARGET, "tabular-nums")}>
            <Link to="/practice">
              <History aria-hidden />
              {ongoingCount > 0 ? `继续刷题 · ${ongoingCount} 场` : "刷题记录"}
            </Link>
          </Button>
          {!isPublicView && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className={TOUCH_TARGET}
              disabled={!hasSelectedCollection}
              onClick={(event) => openPanel({ kind: "create" }, event.currentTarget)}
            >
              <FolderPlus aria-hidden />新建资料组
            </Button>
          )}
        </div>

        <div role="group" aria-label="资料类型" className="ios-scroll flex gap-1.5 overflow-x-auto p-0.5">
          {FILTERS.map((option) => (
            <button
              key={option}
              type="button"
              aria-pressed={filter === option}
              onClick={() => changeFilter(option)}
              className={cn(PILL, TOUCH_TARGET, filter === option
                ? "border-transparent bg-action font-medium text-action-foreground md:bg-hover-soft md:text-ink"
                : "text-ink-soft hover:bg-hover-soft hover:text-ink md:border-transparent")}
            >
              {option}
            </button>
          ))}
        </div>

        {!isPublicView && visibleCollections.length > 1 && (
          <div role="group" aria-label="资料分区" className="ios-scroll flex gap-1.5 overflow-x-auto p-0.5">
            {visibleCollections.map((collection) => (
              <button
                key={collection.id}
                type="button"
                aria-pressed={collection.id === selectedCollectionId}
                onClick={() => setSelectedCollectionId(collection.id)}
                className={cn(PILL, TOUCH_TARGET, collection.id === selectedCollectionId
                  ? "bg-sea-subtle font-medium text-sea"
                  : "text-ink-soft hover:bg-hover-soft hover:text-ink")}
              >
                {collection.name}
              </button>
            ))}
          </div>
        )}

        {isPublicView ? (
          <PublicLibraryShelf query={query} onChanged={refreshAfterPublicChange} />
        ) : (
          <>
        {jobs.length > 0 && (
          <div className="tabular-nums [&>div:first-child]:divide-y [&>div:first-child]:divide-line-light [&>div:first-child]:rounded-none [&>div:first-child]:border-0 [&>div:first-child]:bg-transparent [&>div:first-child]:px-0 [&>div:first-child]:shadow-none max-md:[&_button]:min-h-[44px] max-md:[&_button]:min-w-[44px]">
            <QuestionGenJobsBanner jobs={jobs} />
          </div>
        )}

        {planError && (
          <div role="alert" className="flex items-center justify-between gap-2 border-b border-line-light py-2 text-small text-danger">
            {planError}
            <Button type="button" variant="ghost" size="sm" className={TOUCH_TARGET} onClick={() => setReloadVersion((version) => version + 1)}>重试</Button>
          </div>
        )}

        {activePlans.length > 0 && (
          <Collapsible open={showAllPlans} onOpenChange={setShowAllPlans}>
            <InsetGroup title="继续上次章节" rightHint={`${activePlans.length} 章进行中`} className={cn(RESPONSIVE_LIST, "tabular-nums")}>
              <PlanRows plans={activePlans.slice(0, 3)} />
              {activePlans.length > 3 && (
                <>
                  <CollapsibleContent className="divide-y divide-line-light"><PlanRows plans={activePlans.slice(3)} /></CollapsibleContent>
                  <CollapsibleTrigger asChild>
                    <Button type="button" variant="ghost" size="sm" className={cn(TOUCH_TARGET, "w-full rounded-none text-sea")}>
                      {showAllPlans ? "收起其余章节" : `展开其余 ${activePlans.length - 3} 章`}
                    </Button>
                  </CollapsibleTrigger>
                </>
              )}
            </InsetGroup>
          </Collapsible>
        )}

        {!loading && filteredDocs.length > 0 && (
          <div className="grid grid-cols-2 gap-3 md:hidden">
            {filteredDocs.slice(0, 2).map((doc) => (
              <Link key={doc.id} to={documentLinks(doc)[0].to} className="min-h-[44px] min-w-0 rounded-[20px] border border-line-light bg-ios-card p-3.5 focus-ring active:bg-hover-soft">
                <BookOpen aria-hidden className="size-5 text-sea" />
                <span className="mt-3 block truncate text-[15.5px] font-medium text-ink">{doc.paperTitle || doc.name}</span>
                <span className="mt-0.5 block truncate text-[13px] text-ink-soft tabular-nums">{documentStatus(doc, stats[doc.id], jobDocIds.has(doc.id))}</span>
              </Link>
            ))}
          </div>
        )}

        {groups.length > 0 && (
          <InsetGroup title="资料组" className={RESPONSIVE_LIST}>
            {groups.map((group) => (
              <Link key={group.id} to={`/quiz/group/${encodeURIComponent(group.id)}`} className={cn(ROW_LINK, "md:rounded-sm md:hover:bg-hover-soft")}>
                <FolderOpen aria-hidden className="size-5 shrink-0 text-sea" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[15.5px] font-medium text-ink md:text-[14px]">{group.name}</span>
                  <span className="block text-caption text-ink-soft tabular-nums">
                    {group.doc_count} 份资料
                    {!!group.stats?.total && ` · 已答 ${group.stats.answered}/${group.stats.total} · 对 ${group.stats.correct} · 错 ${group.stats.wrong}`}
                  </span>
                </span>
                <ChevronRight aria-hidden className="size-4 shrink-0 text-ink-disabled" />
              </Link>
            ))}
          </InsetGroup>
        )}

        {loading && visibleUploads.length === 0 ? (
          <Skeleton role="status" aria-label="正在加载资料" className="h-14" />
        ) : filteredDocs.length > 0 || visibleUploads.length > 0 ? (
          <InsetGroup title={filter === "全部" ? "全部资料" : filter} rightHint={`${filteredDocs.length} 份`} className={cn(RESPONSIVE_LIST, "tabular-nums")}>
            {visibleUploads.map((upload) => (
              <div key={upload.id} role="status" aria-busy="true">
                <InsetRow
                  title={upload.name}
                  subtitle="后台解析中…"
                  leading={<Loader2 aria-hidden className="size-4 animate-spin text-sea motion-reduce:animate-none" />}
                  className="md:px-3"
                />
              </div>
            ))}
            {!loading && filteredDocs.map((doc) => (
              <DocumentRow
                key={doc.id}
                doc={doc}
                stats={stats[doc.id]}
                cloudState={cloudStates[doc.id]}
                generating={jobDocIds.has(doc.id)}
                onOpen={(kind, document, trigger) => openPanel({ kind, doc: document }, trigger)}
              />
            ))}
          </InsetGroup>
        ) : groups.length === 0 && (
          <div className="border-t border-line-light py-10 text-center">
            <p className="text-small font-medium text-ink">{search ? "没有找到匹配的资料" : "当前筛选下没有资料"}</p>
            {!search && (
              <Button asChild variant="soft" size="sm" className={cn(TOUCH_TARGET, "mt-3")}>
                <Link to="/knowledge/upload"><Plus aria-hidden />导入资料</Link>
              </Button>
            )}
          </div>
        )}

        {finishedPlans.length > 0 && (
          <Collapsible className="border-t border-line-light">
            <CollapsibleTrigger asChild>
              <Button type="button" variant="ghost" className={cn(TOUCH_TARGET, "group w-full justify-start rounded-sm px-2 tabular-nums")}>
                <ChevronRight aria-hidden className="transition-transform group-data-[state=open]:rotate-90 motion-reduce:transition-none" />
                已学完章节
                <span className="ml-auto text-caption text-ink-disabled">{finishedPlans.length} 章</span>
              </Button>
            </CollapsibleTrigger>
            <CollapsibleContent>
              <InsetGroup className={RESPONSIVE_LIST}><PlanRows plans={finishedPlans} /></InsetGroup>
            </CollapsibleContent>
          </Collapsible>
        )}
          </>
        )}
      </div>

      <BottomSheet
        open={panel?.kind === "actions"}
        onClose={() => {
          setPanel(null)
          window.requestAnimationFrame(() => restoreFocus())
        }}
        title={panelName}
        subtitle="资料操作"
        className="[&_button[aria-label=关闭]]:min-h-[44px] [&_button[aria-label=关闭]]:min-w-[44px]"
      >
        {panelDoc && (
          <div className="divide-y divide-line-light">
            {documentLinks(panelDoc).map(({ label, to, icon: Icon }) => (
              <Button key={to} asChild variant="ghost" className="min-h-[44px] w-full justify-start rounded-sm">
                <Link to={to} onClick={() => setPanel(null)}><Icon aria-hidden />{label}</Link>
              </Button>
            ))}
            <Button type="button" variant="ghost" className="min-h-[44px] w-full justify-start rounded-sm" onClick={() => openPanel({ kind: "reparse", doc: panelDoc }, returnFocusRef.current)}>
              <RotateCw aria-hidden />重新解析（含强制 OCR）
            </Button>
            <Button type="button" variant="ghost" className="min-h-[44px] w-full justify-start rounded-sm text-danger" onClick={() => openPanel({ kind: "delete", doc: panelDoc }, returnFocusRef.current)}>
              <Trash2 aria-hidden />删除
            </Button>
          </div>
        )}
      </BottomSheet>

      <Dialog open={createOpen || reparseOpen} onOpenChange={(open) => { if (!open && !saving) setPanel(null) }}>
        <DialogContent className={ELEVATED_DIALOG} showCloseButton={false} onCloseAutoFocus={restoreFocus}>
          <form onSubmit={save} className="space-y-4">
            <DialogHeader>
              <DialogTitle>{createOpen ? "新建资料组" : "重新解析资料"}</DialogTitle>
              <DialogDescription>
                {createOpen
                  ? "将同一系列的资料集中管理。"
                  : `将按当前 PDF 解析策略重新解析「${panelName}」，更新解析稿、分段与索引，并保留题库和刷题记录。扫描件可能耗时数分钟。`}
              </DialogDescription>
            </DialogHeader>
            {createOpen ? (
              <Input aria-label="资料组名称" placeholder="例如：英语真题" value={groupName} disabled={saving} onChange={(event) => setGroupName(event.target.value)} className={TOUCH_TARGET} />
            ) : (
              <label className="flex min-h-[44px] cursor-pointer items-center justify-between gap-3 text-small text-ink-soft">
                强制 OCR（将 PDF 整篇按扫描件识别）
                <Switch checked={forceOcr} onCheckedChange={setForceOcr} disabled={saving} />
              </label>
            )}
            {actionError && <p role="alert" className="text-small text-danger">{actionError}</p>}
            <DialogFooter>
              <Button type="button" variant="secondary" className={TOUCH_TARGET} disabled={saving} onClick={() => setPanel(null)}>取消</Button>
              <Button type="submit" className={TOUCH_TARGET} disabled={saving || (createOpen && !groupName.trim())}>
                {saving ? "处理中…" : createOpen ? "创建" : "重新解析"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <AlertDialog open={panel?.kind === "delete"} onOpenChange={(open) => { if (!open && !saving) setPanel(null) }}>
        <AlertDialogContent className={ELEVATED_DIALOG} onCloseAutoFocus={restoreFocus}>
          <AlertDialogHeader>
            <AlertDialogTitle>确认删除资料？</AlertDialogTitle>
            <AlertDialogDescription>
              将永久删除「{panelName}」及其解析内容、题库、刷题记录与伴读记录。此操作无法撤销。
            </AlertDialogDescription>
          </AlertDialogHeader>
          {actionError && <p role="alert" className="text-small text-danger">{actionError}</p>}
          <AlertDialogFooter>
            <AlertDialogCancel className={TOUCH_TARGET} disabled={saving}>取消</AlertDialogCancel>
            <AlertDialogAction className={cn(TOUCH_TARGET, "bg-danger text-danger-foreground hover:bg-danger/90")} disabled={saving} onClick={save}>
              {saving ? "删除中…" : "删除"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </AppShell>
  )
}
