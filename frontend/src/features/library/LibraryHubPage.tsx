import { useEffect, useMemo, useRef, useState } from "react"
import { useNavigate, useSearchParams } from "react-router-dom"
import { BookOpen, ChevronRight, FileText, Network, Plus, Search } from "lucide-react"
import { AppShell } from "@/components/layout/AppShell"
import { InsetGroup, InsetRow } from "@/components/blocks/InsetGroup"
import { Skeleton } from "@/components/ui/skeleton"
import { useKbDocuments } from "@/hooks/useKbDocuments"
import { studyPlanApi } from "@/lib/api"
import { onPageSynced, usePageSync } from "@/hooks/usePageSync"
import { planStage, planTitle } from "@/features/study/studyPlanDisplay"
import type { StudyPlanListItem } from "@/features/study/types"
import type { KnowledgeDoc } from "@/types"

type LibraryFilter = "全部" | "教材讲义" | "真题试卷" | "正在学习"

function openDocumentRoute(doc: KnowledgeDoc): string {
  if (doc.material_kind === "exam_paper") {
    return `/exam-papers/${encodeURIComponent(doc.id)}`
  }
  return `/study/workspace/${encodeURIComponent(doc.id)}`
}

function docStatusText(doc: KnowledgeDoc): string {
  if (doc.status === "processing") return "后台解析中"
  if (doc.status === "failed") return "解析失败"
  if (doc.material_kind === "exam_paper") return "真题试卷"
  return doc.pdf_page_count ? `讲义 · ${doc.pdf_page_count} 页` : "本地私有资料"
}

/**
 * 新版「资料与试卷」统一入口（02.05.02 & 02.05.03 冻结标准）：
 * 收口原 /quiz /study /exam-papers /doc-parse /companion 全部资料入口。
 * - 桌面端：Codex 风格无框纯白顶栏 + 发丝线列表（悬停显现快捷入口）
 * - 移动端：Apple Files × Craft iOS 26（30px Large Title + 横向胶囊筛选 + 2 列置顶书架 + 分组列表）
 */
export function LibraryHubPage() {
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const searchInputRef = useRef<HTMLInputElement>(null)
  const { documents, loadingCollections, refreshDocuments } = useKbDocuments({
    preferZone: "study",
  })
  const [plans, setPlans] = useState<StudyPlanListItem[]>([])
  const [loadError, setLoadError] = useState<string | null>(null)
  const [filter, setFilter] = useState<LibraryFilter>("全部")
  const [query, setQuery] = useState("")

  useEffect(() => {
    if (searchParams.get("focus") === "search") {
      searchInputRef.current?.focus()
      const next = new URLSearchParams(searchParams)
      next.delete("focus")
      setSearchParams(next, { replace: true })
    }
  }, [searchParams, setSearchParams])

  usePageSync(["chapter_study_plans", "chapter_study_plan_progress"])
  useEffect(() => onPageSynced(() => void refreshDocuments()), [refreshDocuments])

  const loadLibrary = () => {
    setLoadError(null)
    void refreshDocuments().catch((err: unknown) => {
      setLoadError(err instanceof Error ? err.message : "资料列表加载失败")
    })
    studyPlanApi
      .list()
      .then((res) => setPlans(res.plans || []))
      .catch((err: unknown) => {
        setLoadError((prev) => prev || (err instanceof Error ? err.message : "学习计划加载失败"))
      })
  }

  useEffect(() => {
    let cancelled = false
    void refreshDocuments().catch((err: unknown) => {
      if (!cancelled) setLoadError(err instanceof Error ? err.message : "资料列表加载失败")
    })
    studyPlanApi
      .list()
      .then((res) => {
        if (!cancelled) setPlans(res.plans || [])
      })
      .catch((err: unknown) => {
        if (!cancelled) setLoadError((prev) => prev || (err instanceof Error ? err.message : "学习计划加载失败"))
      })
    return () => {
      cancelled = true
    }
  }, [refreshDocuments])

  const activePlans = useMemo(
    () =>
      plans.filter((p) => {
        const st = planStage(p)
        return st !== "completed" && st !== "failed"
      }),
    [plans],
  )

  const activeDocIds = useMemo(() => new Set(activePlans.map((p) => p.document_id)), [activePlans])

  const filteredDocs = useMemo(() => {
    const q = query.trim().toLowerCase()
    return documents.filter((doc) => {
      if (filter === "真题试卷" && doc.material_kind !== "exam_paper") return false
      if (filter === "教材讲义" && doc.material_kind === "exam_paper") return false
      if (filter === "正在学习" && !activeDocIds.has(doc.id)) return false
      if (q && !doc.name.toLowerCase().includes(q)) return false
      return true
    })
  }, [documents, filter, query, activeDocIds])

  const pinnedDocs = filteredDocs.slice(0, 2)

  return (
    <AppShell maxWidth={920} mobileSurface="grouped">
      {/* ================= 移动端原生 Apple iOS 26 视图 (<md) ================= */}
      <div className="space-y-4 md:hidden">
        <div className="flex items-end justify-between px-1 pt-1">
          <div>
            <div className="text-[12.5px] font-medium text-ink-disabled">私有空间 · 本地离线可读</div>
            <h1 className="mt-0.5 text-[30px] font-bold leading-[1.15] tracking-[-0.028em] text-ink">
              资料
            </h1>
          </div>
          <button
            type="button"
            onClick={() => navigate("/knowledge/upload")}
            aria-label="导入资料"
            className="liquid-glass-subtle flex h-[38px] w-[38px] items-center justify-center rounded-full text-sea active:scale-95"
          >
            <Plus className="h-[19px] w-[19px]" strokeWidth={2.2} />
          </button>
        </div>

        {/* 横向胶囊筛选（隐藏滚动条） */}
        <div className="ios-scroll flex items-center gap-1.5 overflow-x-auto pb-1">
          {(["全部", "教材讲义", "真题试卷", "正在学习"] as LibraryFilter[]).map((tab) => {
            const on = filter === tab
            return (
              <button
                key={tab}
                type="button"
                onClick={() => setFilter(tab)}
                className={
                  on
                    ? "shrink-0 rounded-full bg-action px-3.5 py-1.5 text-[13px] font-medium text-action-foreground"
                    : "shrink-0 rounded-full border border-line-light bg-ios-card px-3.5 py-1.5 text-[13px] font-medium text-ink-soft"
                }
              >
                {tab}
              </button>
            )
          })}
        </div>

        {/* 2 列置顶书架 */}
        {pinnedDocs.length > 0 && (
          <div className="grid grid-cols-2 gap-3">
            {pinnedDocs.map((doc) => (
              <button
                key={doc.id}
                type="button"
                onClick={() => navigate(openDocumentRoute(doc))}
                className="rounded-[20px] border border-line-light bg-ios-card p-3.5 text-left transition-transform active:scale-[0.98]"
              >
                <span className="flex h-8 w-8 items-center justify-center rounded-[10px] bg-sea-subtle text-sea">
                  <BookOpen className="h-4 w-4" strokeWidth={1.8} />
                </span>
                <div className="mt-3 truncate text-[14.5px] font-semibold text-ink">{doc.name}</div>
                <div className="mt-0.5 truncate text-[12px] text-ink-disabled">{docStatusText(doc)}</div>
              </button>
            ))}
          </div>
        )}

        {/* 全部分组列表 */}
        {loadingCollections ? (
          <div className="space-y-2.5">
            <Skeleton className="h-16 w-full rounded-[20px]" />
            <Skeleton className="h-16 w-full rounded-[20px]" />
          </div>
        ) : filteredDocs.length === 0 ? (
          <div className="rounded-[20px] border border-line-light bg-ios-card p-6 text-center">
            <div className="text-[14.5px] font-medium text-ink">还没有导入资料</div>
            <p className="mt-1 text-[12.5px] text-ink-disabled">
              支持 PDF 讲义、真题试卷与图片，导入后后台异步解析。
            </p>
            <button
              type="button"
              onClick={() => navigate("/knowledge/upload")}
              className="mt-4 inline-flex h-10 items-center gap-1.5 rounded-full bg-action px-5 text-[13.5px] font-medium text-action-foreground"
            >
              <Plus className="h-4 w-4" />
              导入第一份资料
            </button>
          </div>
        ) : (
          <InsetGroup title="全部资料" rightHint={`${filteredDocs.length} 份`}>
            {filteredDocs.map((doc) => (
              <InsetRow
                key={doc.id}
                title={doc.name}
                subtitle={`${docStatusText(doc)} · ${doc.updatedAt}`}
                leading={
                  <span className="flex h-9 w-9 items-center justify-center rounded-[11px] bg-surface-subtle text-sea">
                    <FileText className="h-[17px] w-[17px]" strokeWidth={1.7} />
                  </span>
                }
                onClick={() => navigate(openDocumentRoute(doc))}
              />
            ))}
          </InsetGroup>
        )}
      </div>

      {/* ================= 桌面端 Codex 无框视图 (md+) ================= */}
      <div className="hidden py-4 md:block">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="shrink-0 whitespace-nowrap text-[26px] font-semibold tracking-[-0.02em] text-ink">
            资料
          </h1>
          <div className="flex items-center gap-2.5">
            <div className="flex h-[34px] w-[220px] items-center gap-2 rounded-full border border-line-strong bg-surface px-3.5 text-[13px]">
              <Search className="h-3.5 w-3.5 shrink-0 text-ink-disabled" />
              <input
                ref={searchInputRef}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索讲义、真题…"
                className="min-w-0 flex-1 bg-transparent text-[13px] text-ink outline-none placeholder:text-ink-disabled"
              />
            </div>
            <button
              type="button"
              onClick={() => navigate("/study/graph")}
              className="flex h-[34px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-line-light bg-surface px-3.5 text-[13px] font-medium text-ink-soft transition-colors hover:bg-hover-soft hover:text-ink"
            >
              <Network className="h-3.5 w-3.5 text-sea" strokeWidth={1.85} />
              知识图谱
            </button>
            <button
              type="button"
              onClick={() => navigate("/knowledge/upload")}
              className="flex h-[34px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full bg-action px-4 text-[13px] font-medium text-action-foreground transition-transform active:scale-[0.97]"
            >
              <Plus className="h-4 w-4" strokeWidth={2} />
              导入资料
            </button>
          </div>
        </div>

        {/* 轻筛选胶囊 */}
        <div className="mt-5 flex items-center gap-1 text-[13px]">
          {(["全部", "教材讲义", "真题试卷", "正在学习"] as LibraryFilter[]).map((tab) => {
            const on = filter === tab
            return (
              <button
                key={tab}
                type="button"
                onClick={() => setFilter(tab)}
                className={
                  on
                    ? "rounded-full bg-hover-soft px-3 py-1 font-medium text-ink"
                    : "rounded-full px-3 py-1 text-ink-soft transition-colors hover:text-ink"
                }
              >
                {tab}
              </button>
            )
          })}
        </div>

        {/* 进行中的章节关卡快捷续学条（L2 纯发丝线，零嵌套卡片盒） */}
        {activePlans.length > 0 && filter !== "真题试卷" && (
          <div className="mt-5 border-y border-line-light py-3">
            <div className="flex items-center justify-between text-[12px] text-ink-disabled">
              <span>继续上次章节学习</span>
              <span className="tabular-nums">{activePlans.length} 个进行中</span>
            </div>
            <div className="mt-2 flex flex-wrap gap-2">
              {activePlans.slice(0, 3).map((plan) => (
                <button
                  key={plan.id}
                  type="button"
                  onClick={() => navigate(`/study/chapter/${encodeURIComponent(plan.id)}`)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-line-light bg-surface px-3 py-1.5 text-[13px] font-medium text-ink transition-colors hover:bg-hover-soft"
                >
                  <BookOpen className="h-3.5 w-3.5 text-sea" />
                  <span className="max-w-[240px] truncate">{planTitle(plan)}</span>
                  <ChevronRight className="h-3.5 w-3.5 text-ink-disabled" />
                </button>
              ))}
            </div>
          </div>
        )}

        {loadError && (
          <div className="mt-4 flex items-center justify-between border-b border-danger/25 py-2.5 text-[13px] text-danger">
            <span>{loadError}</span>
            <button
              type="button"
              onClick={loadLibrary}
              className="rounded-full border border-line-light px-3 py-1 text-[12px] font-medium text-ink hover:bg-hover-soft"
            >
              重试
            </button>
          </div>
        )}

        {/* 发丝线无框文件列表 */}
        <div className="mt-5">
          {loadingCollections ? (
            <div className="space-y-2.5">
              <Skeleton className="h-14 w-full rounded-lg" />
              <Skeleton className="h-14 w-full rounded-lg" />
              <Skeleton className="h-14 w-full rounded-lg" />
            </div>
          ) : filteredDocs.length === 0 ? (
            <div className="border-t border-line-light py-12 text-center">
              <div className="text-[15px] font-medium text-ink">当前筛选下没有资料</div>
              <p className="mt-1 text-[13px] text-ink-disabled">
                支持 PDF 讲义、真题卷与图片导入，个人资料严格隔离于私有空间。
              </p>
              <button
                type="button"
                onClick={() => navigate("/knowledge/upload")}
                className="mt-4 inline-flex h-9 items-center gap-1.5 rounded-full bg-action px-4 text-[13px] font-medium text-action-foreground"
              >
                <Plus className="h-4 w-4" />
                导入资料
              </button>
            </div>
          ) : (
            <div className="divide-y divide-line-light border-t border-line-light">
              {filteredDocs.map((doc) => (
                <div
                  key={doc.id}
                  className="group flex items-center justify-between px-3.5 py-3 transition-colors hover:bg-hover-soft/70"
                >
                  <button
                    type="button"
                    onClick={() => navigate(openDocumentRoute(doc))}
                    className="flex min-w-0 flex-1 items-center gap-3.5 text-left"
                  >
                    <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-line-light bg-surface-subtle text-sea">
                      <FileText className="h-[16px] w-[16px]" strokeWidth={1.65} />
                    </div>
                    <div className="min-w-0">
                      <div className="truncate text-[14px] font-medium text-ink">{doc.name}</div>
                      <div className="mt-0.5 truncate text-[12px] text-ink-disabled">
                        {docStatusText(doc)}
                      </div>
                    </div>
                  </button>

                  <div className="ml-4 flex shrink-0 items-center gap-3 text-[12.5px] text-ink-disabled">
                    <span className="tabular-nums">{doc.updatedAt}</span>
                    <div className="flex items-center gap-1.5 transition-opacity can-hover:opacity-0 can-hover:group-hover:opacity-100 group-focus-within:opacity-100">
                      {doc.material_kind !== "exam_paper" && (
                        <>
                          <button
                            type="button"
                            onClick={() => navigate(`/study/graph?doc=${encodeURIComponent(doc.id)}`)}
                            className="inline-flex items-center gap-1 rounded-lg border border-line-light bg-surface px-2.5 py-1 text-[12px] text-ink-soft hover:bg-hover-soft hover:text-ink"
                          >
                            <Network className="h-3 w-3 text-sea" />
                            图谱
                          </button>
                          <button
                            type="button"
                            onClick={() => navigate(`/companion/doc/${encodeURIComponent(doc.id)}`)}
                            className="rounded-lg bg-sea-subtle px-2.5 py-1 text-[12px] font-medium text-sea"
                          >
                            伴读
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        onClick={() => navigate(`/quiz/doc/${encodeURIComponent(doc.id)}`)}
                        className="rounded-lg border border-line-light bg-surface px-2.5 py-1 text-[12px] text-ink-soft hover:bg-hover-soft hover:text-ink"
                      >
                        去刷题
                      </button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </AppShell>
  )
}
