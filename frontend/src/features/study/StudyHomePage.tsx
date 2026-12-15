import { useCallback, useEffect, useMemo, useState } from "react"
import { useNavigate } from "react-router-dom"
import { ArrowRight, ChevronDown, ChevronRight, ChevronUp, History, Loader2, Play } from "lucide-react"
import { AppShell } from "@/components/layout/AppShell"
import { PageHeader } from "@/components/blocks/PageHeader"
import { SectionHeader } from "@/components/blocks/SectionHeader"
import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible"
import { EmptyState } from "@/components/ui/empty-state"
import { useKbDocuments } from "@/hooks/useKbDocuments"
import { studyPlanApi } from "@/lib/api"
import { QuizBookCard } from "@/features/quiz/QuizBookCard"
import { onPageSynced, usePageSync } from "@/hooks/usePageSync"
import { planMetaLine, planStage, planTitle, STAGE_LABEL } from "./studyPlanDisplay"
import type { StudyPlanListItem } from "./types"

/** 「继续上次」是否收起（默认收起；用户明确展开过才记成 "0"） */
const ONGOING_FOLD_KEY = "zhishi.study.ongoing.folded"

function readOngoingFolded() {
  try {
    // 只有用户亲手展开过（存了 "0"）才展开，没存过一律当收起
    return localStorage.getItem(ONGOING_FOLD_KEY) !== "0"
  } catch {
    return true
  }
}

function writeOngoingFolded(folded: boolean) {
  try {
    localStorage.setItem(ONGOING_FOLD_KEY, folded ? "1" : "0")
  } catch {
    /* ignore */
  }
}

/**
 * 学习首页：**摆放和资料页一样**——先把书（资料）铺出来。
 *
 * new.md 的入口约定：点「学习」进来看到的还是资料那套摆放；
 * 点开一本书才进「学习工作台」（左资料放大 / 右目录思维导图），
 * 从目录里点一章才开始刷（那一页右侧是 Tina）。
 *
 * 上面再压一条「继续上次」：正在学的章节关卡，一键回到上次那一关。
 */
export function StudyHomePage() {
  const navigate = useNavigate()
  const { documents, loadingCollections, refreshDocuments } = useKbDocuments({
    preferZone: "study",
    ungroupedOnly: true,
  })

  // 试卷走「试卷」入口刷题，不进入学习书架：真题卷不适合按章节学习。
  const studyDocuments = useMemo(
    () => documents.filter((doc) => doc.material_kind !== "exam_paper"),
    [documents],
  )

  const [plans, setPlans] = useState<StudyPlanListItem[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [reloadKey, setReloadKey] = useState(0)
  /** 「继续上次」收起（默认展开，偏好写 localStorage） */
  const [ongoingFolded, setOngoingFolded] = useState(readOngoingFolded)

  const toggleOngoing = useCallback(() => {
    const next = !ongoingFolded
    setOngoingFolded(next)
    writeOngoingFolded(next)
  }, [ongoingFolded])

  // 切到学习页先拉云端（计划/进度本机视角看不到别人做的）
  usePageSync(["chapter_study_plans", "chapter_study_plan_progress", "quiz_answers"])
  useEffect(() => onPageSynced(() => setReloadKey((n) => n + 1)), [])

  const fetchPlans = useCallback(async () => {
    setLoading(true)
    try {
      const res = await studyPlanApi.list()
      setPlans(res.plans || [])
      setError(null)
    } catch (err) {
      setPlans([])
      setError(err instanceof Error ? err.message : "学习记录加载失败")
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void fetchPlans()
    void refreshDocuments()
  }, [fetchPlans, refreshDocuments, reloadKey])

  // 失败的计划不进「继续上次」（没有可继续的进度），
  // 它们只会在对应章节页里带着原因出现；
  // 同一本书同一章可能有多份历史计划，只留最近更新的一份
  // 同步会把同一账号历史设备上的旧计划拉回来；只显示当前本地仍存在的
  // 学习资料对应的计划，也不显示试卷计划。
  const currentDocIds = useMemo(
    () =>
      new Set(
        studyDocuments
          .map((doc) => doc.id)
          .filter((id): id is string => Boolean(id)),
      ),
    [studyDocuments],
  )
  const visiblePlans = useMemo(
    () => plans.filter((plan) => currentDocIds.has(plan.document_id)),
    [plans, currentDocIds],
  )

  const ongoing = useMemo(() => {
    const seen = new Map<string, StudyPlanListItem>()
    for (const plan of visiblePlans) {
      if (planStage(plan) === "completed" || planStage(plan) === "failed") continue
      const key = `${plan.document_id}::${plan.chapter_title || ""}`
      const prev = seen.get(key)
      if (!prev || (plan.updated_at || "") > (prev.updated_at || "")) seen.set(key, plan)
    }
    return [...seen.values()].sort((a, b) =>
      (b.updated_at || "").localeCompare(a.updated_at || ""),
    )
  }, [visiblePlans])
  const finished = useMemo(
    () => visiblePlans.filter((p) => planStage(p) === "completed"),
    [visiblePlans],
  )

  const openPlan = (plan: StudyPlanListItem) => {
    navigate(`/study/chapter/${encodeURIComponent(plan.id)}`, { state: { from: "study" } })
  }

  const loadingDocs = loadingCollections && studyDocuments.length === 0

  return (
    <AppShell maxWidth={1180}>
      <PageHeader title="学习">
        <Button variant="ghost" size="md" onClick={() => navigate("/study/practice")}>
          <History className="w-4 h-4" strokeWidth={2} />
          刷题记录
        </Button>
        <Button variant="primary" size="md" onClick={() => navigate("/quiz")}>
          去资料页
          <ArrowRight className="w-4 h-4" strokeWidth={2} />
        </Button>
      </PageHeader>

      <div className="space-y-7">
        {/* 继续上次：正在学的关卡 */}
        {loading ? (
          <div className="flex items-center gap-2 text-small text-ink-tertiary">
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
            正在翻学习记录…
          </div>
        ) : error ? (
          <div className="flex items-center justify-between gap-3 rounded-md border border-danger/25 bg-danger-soft px-4 py-3">
            <p className="min-w-0 text-small text-danger">
              学习记录加载失败：{error}
            </p>
            <Button variant="ghost" size="sm" onClick={() => setReloadKey((k) => k + 1)}>
              重试
            </Button>
          </div>
        ) : ongoing.length > 0 ? (
          <section>
            <SectionHeader
              title="继续上次"
              subtitle={`${ongoing.length} 章正在学`}
              className={ongoingFolded ? "mb-0" : "mb-3"}
            >
              <Button
                variant="ghost"
                size="sm"
                onClick={toggleOngoing}
                aria-expanded={!ongoingFolded}
                aria-controls="study-ongoing-list"
                title={ongoingFolded ? "展开正在学的章节" : "收起正在学的章节"}
              >
                {ongoingFolded ? (
                  <ChevronDown className="w-4 h-4" strokeWidth={2} />
                ) : (
                  <ChevronUp className="w-4 h-4" strokeWidth={2} />
                )}
                {ongoingFolded ? "展开" : "收起"}
              </Button>
            </SectionHeader>
            <Collapsible open={!ongoingFolded} onOpenChange={() => toggleOngoing()}>
              <CollapsibleContent
                id="study-ongoing-list"
                className="overflow-hidden data-[state=closed]:animate-collapsible-up data-[state=open]:animate-collapsible-down motion-reduce:!animate-none"
              >
                <ul className="space-y-2 pb-1">
                  {ongoing.map((plan) => (
                    <li key={plan.id}>
                      <button
                        type="button"
                        onClick={() => openPlan(plan)}
                        className="flex w-full items-center gap-3 rounded-xl border border-line-light bg-surface px-4 py-3 text-left transition-[border-color,box-shadow] duration-160 shadow-card can-hover:hover:border-primary/45 can-hover:hover:shadow-md focus-ring"
                      >
                        <Play className="h-4 w-4 shrink-0 text-primary" strokeWidth={2} />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-small font-medium text-ink-primary">
                            {planTitle(plan)}
                          </span>
                          <span className="mt-0.5 block truncate text-caption text-ink-tertiary">
                            {planMetaLine(plan)}
                          </span>
                        </span>
                        <span className="shrink-0 text-caption text-ink-tertiary">
                          {STAGE_LABEL[planStage(plan)]}
                        </span>
                        <ChevronRight className="h-4 w-4 shrink-0 text-ink-tertiary" strokeWidth={2} />
                      </button>
                    </li>
                  ))}
                </ul>
              </CollapsibleContent>
            </Collapsible>
          </section>
        ) : null}

        {/* 书本：和资料页一样的摆放，点开进学习工作台 */}
        <section>
          <SectionHeader title="选一本书开始" className="mb-3" />
          {loadingDocs ? (
            <div className="flex items-center justify-center gap-2 py-16 text-ink-tertiary">
              <Loader2 className="h-5 w-5 animate-spin" />
              加载资料…
            </div>
          ) : studyDocuments.length === 0 ? (
            <EmptyState
              icon={History}
              title="还没有可学的资料"
              description="先去上传并解析一本书，再回来按章节学。"
              primaryAction={{ label: "去上传", onClick: () => navigate("/knowledge/upload") }}
              secondaryAction={{ label: "去资料页", onClick: () => navigate("/quiz") }}
            />
          ) : (
            <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
              {studyDocuments.map((doc) => (
                <QuizBookCard
                  key={doc.id}
                  doc={doc}
                  onClick={() => navigate(`/study/workspace/${doc.id}`)}
                />
              ))}
            </div>
          )}
        </section>

        {/* 学完的章节：轻量回看入口 */}
        {finished.length > 0 && (
          <section>
            <SectionHeader title="已学完" subtitle={`${finished.length} 章`} className="mb-3" />
            <ul className="flex flex-wrap gap-2">
              {finished.slice(0, 8).map((plan) => (
                <li key={plan.id}>
                  <button
                    type="button"
                    onClick={() => openPlan(plan)}
                    className="inline-flex items-center gap-1.5 rounded-full border border-line px-3 py-1.5 text-caption text-ink-soft transition-colors hover:border-primary/45 hover:text-primary"
                  >
                    {planTitle(plan)}
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    </AppShell>
  )
}
