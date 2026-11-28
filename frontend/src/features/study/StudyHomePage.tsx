import { useCallback, useEffect, useMemo, useState } from "react"
import { useNavigate } from "react-router-dom"
import { ArrowRight, BookOpen, ChevronRight, History, Loader2, RefreshCw, XCircle } from "lucide-react"
import { AppShell } from "@/components/layout/AppShell"
import { PageHeader } from "@/components/blocks/PageHeader"
import { SectionHeader } from "@/components/blocks/SectionHeader"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { EmptyState } from "@/components/ui/empty-state"
import { studyPlanApi } from "@/lib/api"
import { formatUpdatedAt, planLevelText, planStage, planTitle, STAGE_LABEL } from "./studyPlanDisplay"
import type { StudyPlanStage } from "./studyPlanDisplay"
import type { StudyPlanListItem } from "./types"

/** 状态 → 徽标配色：生成中用中性，进行中用品牌青绿，已完成用墨绿，失败用砖红 */
const STAGE_BADGE: Record<StudyPlanStage, "neutral" | "primary" | "success" | "danger"> = {
  generating: "neutral",
  active: "primary",
  completed: "success",
  failed: "danger",
}

function byUpdatedDesc(a: StudyPlanListItem, b: StudyPlanListItem): number {
  return (b.updated_at || "").localeCompare(a.updated_at || "")
}

/**
 * 学习首页：所有章节关卡学习的续做入口。
 *
 * - 数据来自 `GET /api/v1/study-plans`（不带 document_id，跨书汇总）；
 * - 分「进行中的学习」「已完成」两段，按更新时间倒序；
 * - 有生成中的关卡时每 4 秒静默刷一次，生成完自然挪到进行中。
 */
export function StudyHomePage() {
  const navigate = useNavigate()
  const [plans, setPlans] = useState<StudyPlanListItem[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)

  const fetchPlans = useCallback(async (silent: boolean) => {
    if (silent) setRefreshing(true)
    else setLoading(true)
    try {
      const res = await studyPlanApi.list()
      setPlans(res.plans || [])
      setError(null)
    } catch (err) {
      if (!silent) setPlans([])
      setError(err instanceof Error ? err.message : "学习列表加载失败")
    } finally {
      setLoading(false)
      setRefreshing(false)
    }
  }, [])

  useEffect(() => {
    void fetchPlans(false)
  }, [fetchPlans, reloadKey])

  const ongoing = useMemo(
    () => plans.filter((p) => planStage(p) !== "completed").sort(byUpdatedDesc),
    [plans],
  )
  const finished = useMemo(
    () => plans.filter((p) => planStage(p) === "completed").sort(byUpdatedDesc),
    [plans],
  )

  const hasGenerating = ongoing.some((p) => planStage(p) === "generating")

  // 生成中是后台任务，静默轮询等它变成 ready
  useEffect(() => {
    if (!hasGenerating) return
    const timer = window.setInterval(() => void fetchPlans(true), 4000)
    return () => window.clearInterval(timer)
  }, [hasGenerating, fetchPlans])

  const openPlan = (plan: StudyPlanListItem) => {
    // state.from = "study"：章节页据此把「返回」指回学习首页而不是资料页
    navigate(`/study/chapter/${encodeURIComponent(plan.id)}`, { state: { from: "study" } })
  }

  const renderRows = (rows: StudyPlanListItem[]) => (
    <ul className="space-y-2.5">
      {rows.map((plan) => {
        const stage = planStage(plan)
        return (
          <li
            key={plan.id}
            className="rounded-[4px] border border-line-light bg-paper-2/50 px-4 py-3.5 sm:px-5"
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <p className="text-title-s text-ink truncate-1">{planTitle(plan)}</p>
                  <Badge variant={STAGE_BADGE[stage]}>{STAGE_LABEL[stage]}</Badge>
                </div>
                <p className="text-caption text-ink-disabled mt-1">
                  {planLevelText(plan)} · {formatUpdatedAt(plan.updated_at)}更新
                </p>
              </div>
              <Button
                variant={stage === "completed" ? "secondary" : "primary"}
                size="sm"
                onClick={() => openPlan(plan)}
              >
                继续学习
                <ChevronRight className="w-4 h-4" strokeWidth={2} />
              </Button>
            </div>
          </li>
        )
      })}
    </ul>
  )

  return (
    <AppShell maxWidth={820}>
      <PageHeader title="学习" subtitle="进行中的关卡和已通关的章节">
        <Button variant="ghost" size="md" onClick={() => navigate("/study/practice")}>
          <History className="w-4 h-4" strokeWidth={2} />
          刷题记录
        </Button>
        <Button variant="primary" size="md" onClick={() => navigate("/quiz")}>
          去资料挑书
          <ArrowRight className="w-4 h-4" strokeWidth={2} />
        </Button>
      </PageHeader>

      {loading ? (
        <div className="flex items-center justify-center gap-2 py-20 text-caption text-ink-disabled">
          <Loader2 className="w-4 h-4 animate-spin" />
          正在翻学习记录…
        </div>
      ) : error && !plans.length ? (
        <div className="rounded-[4px] border border-line-light bg-paper-2/50 py-4">
          <EmptyState
            icon={XCircle}
            title="学习列表没打开"
            description={error}
            size="sm"
            primaryAction={{ label: "重试", onClick: () => setReloadKey((k) => k + 1) }}
          />
        </div>
      ) : !plans.length ? (
        <div className="rounded-[4px] border border-line-light bg-paper-2/50">
          <EmptyState
            icon={BookOpen}
            title="还没有开始学习"
            description="去资料页挑一本书，点某一章的「学习这一章」。"
            size="md"
            primaryAction={{ label: "去资料页", onClick: () => navigate("/quiz") }}
            secondaryAction={{ label: "刷题记录", onClick: () => navigate("/study/practice") }}
          />
        </div>
      ) : (
        <div className="space-y-8">
          {ongoing.length > 0 && (
            <section>
              <SectionHeader
                title="进行中的学习"
                subtitle={`${ongoing.length} 章在学`}
                className="mb-3"
              >
                {hasGenerating && (
                  <span className="inline-flex items-center gap-1.5 text-caption text-ink-disabled">
                    <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? "animate-spin" : ""}`} />
                    生成中
                  </span>
                )}
              </SectionHeader>
              {renderRows(ongoing)}
            </section>
          )}

          {finished.length > 0 && (
            <section>
              <SectionHeader title="已完成" subtitle={`${finished.length} 章通关`} className="mb-3" />
              {renderRows(finished)}
            </section>
          )}

          {error && (
            <p className="text-caption text-danger">
              {error}
              <button
                type="button"
                className="ml-2 underline hover:text-sea"
                onClick={() => setReloadKey((k) => k + 1)}
              >
                重试
              </button>
            </p>
          )}
        </div>
      )}
    </AppShell>
  )
}
