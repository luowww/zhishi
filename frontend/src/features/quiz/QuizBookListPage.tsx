import { useEffect, useMemo, useRef, useState } from "react"
import { useNavigate, useSearchParams } from "react-router-dom"
import { Brain, FolderPlus, Loader2, Library, Play, Trash2, Upload } from "lucide-react"
import { AppShell } from "@/components/layout/AppShell"
import { PageHeader } from "@/components/blocks/PageHeader"
import { EmptyState } from "@/components/ui/empty-state"
import { Button } from "@/components/ui/button"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { useKbDocuments } from "@/hooks/useKbDocuments"
import { usePageSync, onPageSynced } from "@/hooks/usePageSync"
import { kbApi, questionsApi, quizApi, storageApi } from "@/lib/api"
import { toast } from "sonner"
import { QuizBookCard, type BookCardStats } from "./QuizBookCard"
import { QuizGroupCard } from "./QuizGroupCard"
import { QuestionGenJobsBanner } from "./QuestionGenJobsBanner"
import type { DocumentGroupItem, KnowledgeDoc, QuestionGenJob } from "@/types"
import { examPaperApi, type ExamPaperSummary } from "@/features/exam-papers/examPaperApi"
import {
  listPendingUploads,
  removePendingUploadsByName,
  subscribePendingUploads,
  type PendingUpload,
} from "@/features/knowledge-base/pendingUploads"

export function QuizBookListPage() {
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const tab = searchParams.get("tab") === "papers" ? "papers" : "materials"
  const setTab = (value: "materials" | "papers") => {
    const next = new URLSearchParams(searchParams)
    if (value === "papers") next.set("tab", "papers")
    else next.delete("tab")
    setSearchParams(next, { replace: true })
  }
  const [pendingUploads, setPendingUploads] = useState<PendingUpload[]>(() => listPendingUploads())
  const [papers, setPapers] = useState<ExamPaperSummary[]>([])
  const [papersLoading, setPapersLoading] = useState(false)
  const [examDocIds, setExamDocIds] = useState<Set<string>>(new Set())
  const [cloudStates, setCloudStates] = useState<Record<string, "local" | "cloud_only" | "synced" | "paused">>({})
  const {
    collections,
    selectedCollectionId,
    setSelectedCollectionId,
    selectedCollection,
    documents,
    loadingCollections,
    refreshDocuments,
  } = useKbDocuments({ preferZone: "study", ungroupedOnly: true })

  // 切到资料页时拉一次云端数据（分区 + 资料 + 分段），拉完刷新列表
  usePageSync(["kb_collections", "documents", "document_segments"])
  useEffect(() => onPageSynced(() => refreshDocuments()), [refreshDocuments])

  // 上传页在另一个路由，回到资料页后可能刚好还没入库/还没同步过来；
  // 资料页保持轻量轮询，新资料和「入库中」状态能自动出现，不需要手动刷新。
  useEffect(() => {
    if (tab !== "materials") return
    const timer = window.setInterval(() => {
      void refreshDocuments(true)
    }, 2500)
    return () => window.clearInterval(timer)
  }, [tab, refreshDocuments])

  const [statsMap, setStatsMap] = useState<Record<string, BookCardStats>>({})
  const [loadingStats, setLoadingStats] = useState(false)
  const [genJobs, setGenJobs] = useState<QuestionGenJob[]>([])
  const [statsEpoch, setStatsEpoch] = useState(0)
  const [ongoingCount, setOngoingCount] = useState(0)
  const hadJobsRef = useRef(false)
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; name: string } | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [reparseTarget, setReparseTarget] = useState<KnowledgeDoc | null>(null)
  const [reparseForce, setReparseForce] = useState(false)
  const [reparsing, setReparsing] = useState(false)
  const [reparseError, setReparseError] = useState<string | null>(null)
  const [groups, setGroups] = useState<DocumentGroupItem[]>([])
  const [createOpen, setCreateOpen] = useState(false)
  const [newGroupName, setNewGroupName] = useState("")
  const [creating, setCreating] = useState(false)

  const loadGroups = async () => {
    if (!selectedCollectionId) {
      setGroups([])
      return
    }
    try {
      const res = await kbApi.listGroups(selectedCollectionId)
      setGroups(res.groups || [])
    } catch {
      setGroups([])
    }
  }

  useEffect(() => {
    void loadGroups()
  }, [selectedCollectionId, statsEpoch])

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return
    setDeleting(true)
    setDeleteError(null)
    try {
      await kbApi.deleteDocument(deleteTarget.id)
      setDeleteTarget(null)
      setStatsMap((prev) => {
        const next = { ...prev }
        delete next[deleteTarget.id]
        return next
      })
      await refreshDocuments()
      examPaperApi.list().then((res) => setPapers(res.papers ?? [])).catch(() => {})
      setStatsEpoch((n) => n + 1)
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : "删除失败，请稍后重试")
    } finally {
      setDeleting(false)
    }
  }

  const handleConfirmReparse = async () => {
    if (!reparseTarget) return
    setReparsing(true)
    setReparseError(null)
    try {
      await kbApi.reparseDocument(reparseTarget.id, reparseForce)
      setReparseTarget(null)
      toast.success("已触发重新解析，稍后刷新查看")
      await refreshDocuments()
      setStatsEpoch((n) => n + 1)
    } catch (err) {
      setReparseError(err instanceof Error ? err.message : "触发重新解析失败")
    } finally {
      setReparsing(false)
    }
  }

  const handleCreateGroup = async () => {
    const name = newGroupName.trim()
    if (!name || !selectedCollectionId) return
    setCreating(true)
    try {
      const g = await kbApi.createGroup({ name, collection_id: selectedCollectionId })
      setCreateOpen(false)
      setNewGroupName("")
      toast.success("已创建资料组")
      navigate(`/quiz/group/${g.id}`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "创建失败")
    } finally {
      setCreating(false)
    }
  }

  useEffect(() => {
    let cancelled = false
    storageApi
      .items()
      .then((res) => {
        if (cancelled) return
        setCloudStates(Object.fromEntries((res.items ?? []).map((item) => [item.id, item.state])))
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [])

  // 资料接口某些设备/旧数据不带 material_kind；试卷列表兜底，避免试卷混在资料里。
  useEffect(() => {
    let cancelled = false
    examPaperApi
      .list()
      .then((res) => {
        if (cancelled) return
        setExamDocIds(new Set((res.papers ?? []).map((paper) => paper.document_id || paper.id)))
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    if (tab !== "papers") return
    let cancelled = false
    let first = true
    const load = () => {
      examPaperApi
        .list()
        .then((res) => {
          if (!cancelled) setPapers(res.papers ?? [])
        })
        .catch(() => {
          if (!cancelled && first) setPapers([])
        })
        .finally(() => {
          if (!cancelled && first) {
            first = false
            setPapersLoading(false)
          }
        })
    }
    setPapersLoading(true)
    load()
    // 上传解析完成到试卷记录落库有延迟；停留试卷 tab 时轮询，避免“上传成功但列表没出现”。
    const timer = window.setInterval(load, 3000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [tab])

  useEffect(() => {
    const sync = () => setPendingUploads(listPendingUploads())
    const unsubscribe = subscribePendingUploads(sync)
    sync()
    return unsubscribe
  }, [])

  useEffect(() => {
    // 只有「真实卡片已经可见」才移除占位：
    // - 普通资料出现在资料列表；
    // - 试卷出现在试卷列表。
    // 不能一看到 documents 行就删：试卷行已入库但 exam_papers 还没落库时，
    // 两个列表都可能暂时没有它，占位会被误删。
    const visibleNames = [
      ...documents
        .filter((doc) => doc.material_kind !== "exam_paper")
        .map((doc) => doc.name),
      ...papers.flatMap((paper) => [paper.document_name || "", paper.title || ""]),
    ].filter(Boolean)
    if (visibleNames.length > 0) removePendingUploadsByName(visibleNames)
    setPendingUploads((prev) => prev.filter((item) => !visibleNames.includes(item.name)))
  }, [documents, papers])

  // 只有一个「学习区」时，不再显示历史遗留的空「默认」分区。
  const visibleCollections = useMemo(() => {
    const studyCols = collections.filter((c) => c.zone !== "life")
    const hasDefault = studyCols.some((c) => c.is_default)
    return studyCols.filter((c) => !(hasDefault && c.name === "默认"))
  }, [collections])

  const studyDocs = useMemo(() => {
    return documents.filter(
      (d) =>
        (d.zone !== "life" || !selectedCollection?.zone) &&
        d.material_kind !== "exam_paper" &&
        !examDocIds.has(d.id),
    )
  }, [documents, selectedCollection, examDocIds])

  useEffect(() => {
    if (studyDocs.length === 0) {
      setStatsMap({})
      return
    }
    let cancelled = false
    setLoadingStats(true)

    const loadAll = async () => {
      const results: Record<string, BookCardStats> = {}
      for (const doc of studyDocs) {
        if (cancelled) return
        try {
          const res = await questionsApi.list({ document_id: doc.id })
          const items = res.questions || []
          const total = res.total ?? (Array.isArray(items) ? items.length : 0)
          results[doc.id] = {
            total,
            answered: res.answered_count ?? 0,
            correct: res.correct_count ?? 0,
            wrong: res.wrong_count ?? 0,
            unknown: res.unknown_count ?? 0,
          }
        } catch {
          results[doc.id] = { total: 0, answered: 0, correct: 0, wrong: 0, unknown: 0 }
        }
      }
      if (!cancelled) setStatsMap(results)
    }

    loadAll().finally(() => {
      if (!cancelled) setLoadingStats(false)
    })

    return () => {
      cancelled = true
    }
  }, [studyDocs, statsEpoch])

  useEffect(() => {
    let cancelled = false
    quizApi
      .listActiveSessions()
      .then((res) => {
        if (!cancelled) setOngoingCount((res.sessions || []).length)
      })
      .catch(() => {
        if (!cancelled) setOngoingCount(0)
      })
    return () => {
      cancelled = true
    }
  }, [statsEpoch])

  useEffect(() => {
    let cancelled = false
    const tick = async () => {
      try {
        const res = await questionsApi.listJobs()
        const jobs = res.jobs || []
        if (cancelled) return
        setGenJobs(jobs)
        if (hadJobsRef.current && jobs.length === 0) {
          setStatsEpoch((n) => n + 1)
        }
        hadJobsRef.current = jobs.length > 0
      } catch {
        if (!cancelled) setGenJobs([])
      }
    }
    void tick()
    const timer = window.setInterval(tick, 2500)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [])

  const processingIds = useMemo(
    () => new Set(genJobs.map((j) => j.document_id)),
    [genJobs]
  )

  const isEmpty = studyDocs.length === 0 && groups.length === 0

  return (
    <AppShell maxWidth={1180}>
      <PageHeader title="资料" subtitle="你的书本、题目都在这里">
        {loadingStats ? (
          <span className="inline-flex items-center gap-1.5 text-caption text-ink-tertiary">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            正在加载统计…
          </span>
        ) : null}
        <Button variant="secondary" size="md" onClick={() => setCreateOpen(true)} disabled={!selectedCollectionId}>
          <FolderPlus className="w-4 h-4 mr-2" strokeWidth={2} />
          新建资料组
        </Button>
        <Button variant="primary" size="md" onClick={() => navigate("/knowledge/upload")}>
          <Upload className="w-4 h-4 mr-2" strokeWidth={2} />
          上传
        </Button>
      </PageHeader>

      <div className="mb-4 inline-flex items-center gap-1 rounded-full border border-line-light bg-paper-2 p-1">
        <button
          type="button"
          onClick={() => setTab("materials")}
          className={
            tab === "materials"
              ? "h-8 rounded-full bg-surface px-4 text-caption font-medium text-primary shadow-sm"
              : "h-8 rounded-full px-4 text-caption text-ink-soft hover:text-ink"
          }
        >
          资料
        </button>
        <button
          type="button"
          onClick={() => setTab("papers")}
          className={
            tab === "papers"
              ? "h-8 rounded-full bg-surface px-4 text-caption font-medium text-primary shadow-sm"
              : "h-8 rounded-full px-4 text-caption text-ink-soft hover:text-ink"
          }
        >
          试卷
        </button>
      </div>

      {tab === "papers" ? (
        papersLoading ? (
          <div className="flex items-center justify-center gap-2 py-16 text-small text-ink-tertiary">
            <Loader2 className="h-4 w-4 animate-spin" />
            加载试卷…
          </div>
        ) : papers.length === 0 && pendingUploads.length === 0 ? (
          <EmptyState
            icon={Library}
            title="暂无试卷"
            description="上传试卷资料，解析完成后会出现在这里。"
            primaryAction={{ label: "去上传", onClick: () => navigate("/knowledge/upload") }}
          />
        ) : (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {pendingUploads.map((item) => (
              <div
                key={item.id}
                className="flex items-start gap-3 rounded-2xl border border-line-soft bg-paper-2/70 px-4 py-3.5 opacity-80"
                aria-busy="true"
              >
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-paper-2">
                  <Loader2 className="h-4 w-4 animate-spin text-ink-disabled" strokeWidth={2} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-body font-medium text-ink-secondary">{item.name}</span>
                  <span className="mt-0.5 block text-caption text-ink-tertiary">正在解析试卷…</span>
                </span>
              </div>
            ))}
            {papers.map((paper) => (
              <div key={paper.document_id} className="group relative">
                <button
                  type="button"
                  onClick={() => navigate(`/exam-papers/${encodeURIComponent(paper.document_id)}`)}
                  className="flex w-full items-start gap-3 rounded-2xl border border-line-soft bg-paper px-4 py-3.5 pr-12 text-left transition-colors hover:border-sea/35 hover:bg-surface-soft"
                >
                  <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-sea-subtle text-sea">
                    <Library className="h-4 w-4" strokeWidth={2} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-body font-medium text-ink">{paper.title}</span>
                    <span className="mt-0.5 block text-caption text-ink-tertiary">
                      {paper.document_name || paper.document_id}
                    </span>
                  </span>
                  <span className="shrink-0 rounded-full bg-sea-subtle px-2 py-0.5 text-[10px] font-medium text-sea">
                    试卷
                  </span>
                </button>
                <button
                  type="button"
                  aria-label={`删除试卷 ${paper.title}`}
                  title="删除试卷"
                  onClick={(event) => {
                    event.stopPropagation()
                    setDeleteError(null)
                    setDeleteTarget({ id: paper.document_id, name: paper.title })
                  }}
                  className="absolute right-2 top-2 flex h-7 w-7 items-center justify-center rounded-md text-ink-disabled opacity-0 transition-colors hover:bg-danger-soft hover:text-danger group-hover:opacity-100 focus:opacity-100 sm:opacity-0"
                >
                  <Trash2 className="h-4 w-4" strokeWidth={2} />
                </button>
              </div>
            ))}
          </div>
        )
      ) : loadingCollections ? (
        <div className="flex items-center justify-center py-20 text-ink-tertiary gap-2">
          <Loader2 className="w-5 h-5 animate-spin" />
          <span>加载中...</span>
        </div>
      ) : collections.length === 0 ? (
        <EmptyState
          icon={Brain}
          title="暂无资料"
          description="先上传学习资料，解析完成后会显示在这里"
          primaryAction={{ label: "去上传", onClick: () => navigate("/knowledge/upload") }}
        />
      ) : isEmpty ? (
        <EmptyState
          icon={Library}
          title="暂无文档"
          description="还没有上传文档，上传后即可刷题、出题；也可先建资料组收纳系列资料"
          primaryAction={{ label: "去上传", onClick: () => navigate("/knowledge/upload") }}
        />
      ) : (
        <div className="space-y-6">
          {ongoingCount > 0 ? (
            <button
              type="button"
              onClick={() => navigate("/study/practice")}
              className="w-full flex items-center gap-3 rounded-2xl border border-sea/30 bg-sea-subtle/60 px-4 py-3.5 text-left hover:border-sea/50 transition-colors"
            >
              <Play className="w-5 h-5 text-sea shrink-0" strokeWidth={2} />
              <div className="min-w-0 flex-1">
                <p className="text-body font-medium text-ink">有 {ongoingCount} 场刷题还没结束</p>
              </div>
              <span className="text-caption text-sea shrink-0">去继续</span>
            </button>
          ) : null}
          <QuestionGenJobsBanner jobs={genJobs} />
          {/* 分区 Tab：只列学习区。产品上不做「生活区」（资料一律归学习区），
              历史库里可能还残留 zone=life 的分区，这里过滤掉。 */}
          {visibleCollections.length > 1 && (
            <div className="inline-flex self-start w-fit max-w-full overflow-x-auto items-center gap-1 rounded-full border border-line-light bg-paper-2 p-1">
              {visibleCollections.map((coll) => (
                  <button
                    key={coll.id}
                    type="button"
                    aria-pressed={coll.id === selectedCollectionId}
                    onClick={() => setSelectedCollectionId(coll.id === selectedCollectionId ? "" : coll.id)}
                    className={`h-8 px-3.5 whitespace-nowrap shrink-0 rounded-full text-caption font-medium transition-fine focus-ring
                      ${
                        coll.id === selectedCollectionId
                          ? "bg-surface text-primary shadow-sm"
                          : "text-ink-soft can-hover:hover:text-ink"
                      }`}
                  >
                    {coll.name}
                  </button>
                ))}
            </div>
          )}

          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-4">
            {pendingUploads.map((item) => (
              <div
                key={item.id}
                className="rounded-2xl border border-line-soft bg-paper-2/70 p-3.5 opacity-80"
                aria-busy="true"
              >
                <div className="flex h-28 items-center justify-center rounded-xl bg-paper-2">
                  <Loader2 className="h-6 w-6 animate-spin text-ink-disabled" strokeWidth={2} />
                </div>
                <div className="mt-3 line-clamp-2 text-small font-medium text-ink-secondary">
                  {item.name}
                </div>
                <div className="mt-1 text-caption text-ink-tertiary">正在解析…</div>
              </div>
            ))}
            {groups.map((g) => (
              <QuizGroupCard key={g.id} group={g} onClick={() => navigate(`/quiz/group/${g.id}`)} />
            ))}
            {studyDocs.map((doc) => {
              const isScanning =
                (doc.ocr_status === "processing" || doc.is_scanned_pdf) &&
                doc.status !== "indexed"
              return (
              <div key={doc.id} className="group relative">
              <QuizBookCard
                doc={
                  processingIds.has(doc.id)
                    ? { ...doc, question_gen_status: "processing" }
                    : doc
                }
                stats={statsMap[doc.id] ?? null}
                cloudState={cloudStates[doc.id]}
                onClick={() =>
                  navigate(
                    doc.material_kind === "exam_paper"
                      ? `/exam-papers/${encodeURIComponent(doc.id)}`
                      : `/quiz/doc/${doc.id}`,
                  )
                }
                onReparse={(e) => {
                  e.stopPropagation()
                  setReparseError(null)
                  setReparseForce(false)
                  setReparseTarget(doc)
                }}
                onDelete={(e) => {
                  e.stopPropagation()
                  setDeleteError(null)
                  setDeleteTarget({ id: doc.id, name: doc.name })
                }}
              />
              {isScanning ? (
                <div
                  role="tooltip"
                  className="pointer-events-none invisible absolute bottom-full left-1/2 z-30 mb-2 w-64 -translate-x-1/2 rounded-lg border border-sea/20 bg-paper px-3 py-2 text-[11px] leading-5 text-ink-secondary opacity-0 shadow-lg transition-opacity duration-150 group-hover:visible group-hover:opacity-100"
                >
                  检测到这是扫描件，正在 OCR 识别并转成可检索文本；页数多时需要几分钟，完成后即可伴读。
                </div>
              ) : null}
              </div>
              )
            })}
          </div>
        </div>
      )}

      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>新建资料组</DialogTitle>
          </DialogHeader>
          <input
            className="w-full h-10 px-3.5 rounded-sm border border-line bg-surface text-body text-ink focus:outline-none focus:border-sea-bright/60 focus:ring-2 focus:ring-sea-bright/15"
            placeholder="例如：英语真题"
            value={newGroupName}
            onChange={(e) => setNewGroupName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void handleCreateGroup()
            }}
          />
          <DialogFooter>
            <Button variant="secondary" onClick={() => setCreateOpen(false)} disabled={creating}>
              取消
            </Button>
            <Button
              variant="primary"
              onClick={() => void handleCreateGroup()}
              disabled={creating || !newGroupName.trim()}
            >
              {creating ? "创建中..." : "创建"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog
        open={!!deleteTarget}
        onOpenChange={(open) => {
          if (!open && !deleting) {
            setDeleteTarget(null)
            setDeleteError(null)
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>确认删除？</AlertDialogTitle>
            <AlertDialogDescription>
              将永久删除「{deleteTarget?.name}」，包括原文、分段、图片、向量索引、题库、刷题记录、伴学对话与 Tip。此操作不可撤销。
            </AlertDialogDescription>
          </AlertDialogHeader>
          {deleteError && <p className="text-small text-danger px-1">{deleteError}</p>}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>取消</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault()
                void handleConfirmDelete()
              }}
              disabled={deleting}
              className="bg-danger text-white hover:bg-danger/90"
            >
              {deleting ? "删除中..." : "删除"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={!!reparseTarget}
        onOpenChange={(open) => {
          if (!open && !reparsing) {
            setReparseTarget(null)
            setReparseError(null)
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>重新解析资料？</AlertDialogTitle>
            <AlertDialogDescription>
              将用当前「PDF 解析策略」重新解析「{reparseTarget?.name}」，覆盖原解析稿、分段与向量索引（题库、刷题记录等不受影响）。扫描件或公式卷可能耗时数分钟。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <label className="flex items-center gap-2 text-small text-ink-soft px-1 select-none">
            <input
              type="checkbox"
              checked={reparseForce}
              onChange={(e) => setReparseForce(e.target.checked)}
              className="h-4 w-4"
            />
            强制 OCR（把 PDF 当扫描件整篇走 MinerU）
          </label>
          {reparseError && <p className="text-small text-danger px-1">{reparseError}</p>}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={reparsing}>取消</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault()
                void handleConfirmReparse()
              }}
              disabled={reparsing}
            >
              {reparsing ? "触发中..." : "重新解析"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </AppShell>
  )
}
