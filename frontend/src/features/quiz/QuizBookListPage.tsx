import { useEffect, useMemo, useRef, useState } from "react"
import { useNavigate } from "react-router-dom"
import { Brain, FolderPlus, Loader2, Library, Play, Upload } from "lucide-react"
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
import { kbApi, questionsApi, quizApi } from "@/lib/api"
import { toast } from "sonner"
import { QuizBookCard, type BookCardStats } from "./QuizBookCard"
import { QuizGroupCard } from "./QuizGroupCard"
import { QuestionGenJobsBanner } from "./QuestionGenJobsBanner"
import { ParsingTasksBanner } from "./ParsingTasksBanner"
import type { DocumentGroupItem, KnowledgeDoc, QuestionGenJob } from "@/types"

export function QuizBookListPage() {
  const navigate = useNavigate()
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

  const [statsMap, setStatsMap] = useState<Record<string, BookCardStats>>({})
  const [loadingStats, setLoadingStats] = useState(false)
  const [genJobs, setGenJobs] = useState<QuestionGenJob[]>([])
  const [statsEpoch, setStatsEpoch] = useState(0)
  const [ongoingCount, setOngoingCount] = useState(0)
  const hadJobsRef = useRef(false)
  const [deleteTarget, setDeleteTarget] = useState<KnowledgeDoc | null>(null)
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

  const studyDocs = useMemo(() => {
    return documents.filter((d) => d.zone !== "life" || !selectedCollection?.zone)
  }, [documents, selectedCollection])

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
        <Button variant="secondary" size="md" onClick={() => setCreateOpen(true)} disabled={!selectedCollectionId}>
          <FolderPlus className="w-4 h-4 mr-2" strokeWidth={2} />
          新建资料组
        </Button>
        <Button variant="primary" size="md" onClick={() => navigate("/knowledge/upload")}>
          <Upload className="w-4 h-4 mr-2" strokeWidth={2} />
          上传
        </Button>
      </PageHeader>

      {loadingCollections ? (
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
          <ParsingTasksBanner />
          {/* 分区 Tab：只列学习区。产品上不做「生活区」（资料一律归学习区），
              历史库里可能还残留 zone=life 的分区，这里过滤掉。 */}
          {collections.filter((c) => c.zone !== "life").length > 1 && (
            <div className="inline-flex self-start w-fit max-w-full overflow-x-auto items-center gap-1 rounded-full border border-line-light bg-paper-2 p-1">
              {collections
                .filter((c) => c.zone !== "life")
                .map((coll) => (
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

          {loadingStats && (
            <div className="flex items-center gap-2 text-small text-ink-tertiary">
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
              <span>加载统计...</span>
            </div>
          )}

          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-4">
            {groups.map((g) => (
              <QuizGroupCard key={g.id} group={g} onClick={() => navigate(`/quiz/group/${g.id}`)} />
            ))}
            {studyDocs.map((doc) => (
              <QuizBookCard
                key={doc.id}
                doc={
                  processingIds.has(doc.id)
                    ? { ...doc, question_gen_status: "processing" }
                    : doc
                }
                stats={statsMap[doc.id] ?? null}
                onClick={() => navigate(`/quiz/doc/${doc.id}`)}
                onReparse={(e) => {
                  e.stopPropagation()
                  setReparseError(null)
                  setReparseForce(false)
                  setReparseTarget(doc)
                }}
                onDelete={(e) => {
                  e.stopPropagation()
                  setDeleteError(null)
                  setDeleteTarget(doc)
                }}
              />
            ))}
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
            <AlertDialogTitle>确认删除资料？</AlertDialogTitle>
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
