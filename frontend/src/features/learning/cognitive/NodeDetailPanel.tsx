import { useEffect, useState } from "react"
import { Link } from "react-router-dom"
import { Check, TriangleAlert, CircleAlert, CircleHelp, Circle } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { useUI } from "@/context/UIContext"
import { resolveTaskRoute } from "@/features/tasks/TasksPage"
import type { TagStats, DailyTaskItem } from "@/types"
import { cognitiveApi } from "./api"
import type { Diagnosis } from "./useCognitiveDiagnosis"
import {
  classify,
  domainName,
  evidenceText,
  labels,
  localDetail,
  nodeName,
  percent,
  todayTask,
  type Detail,
  type Point,
  type Status,
} from "./types"

const badges = {
  mastered: ["success", Check],
  familiar: ["warning", TriangleAlert],
  risk: ["ember", CircleAlert],
  verify: ["info", CircleHelp],
  unseen: ["neutral", Circle],
} as const
export function StateBadge({ status }: { status: Status }) {
  const [variant, Icon] = badges[status]
  return (
    <Badge variant={variant}>
      <Icon aria-hidden className="size-3" />
      {labels[status]}
    </Badge>
  )
}

export function usePointDetail(point: Point, domain: string, d: Diagnosis, tags: TagStats[], enabled = true) {
  const [response, setResponse] = useState<{ id: string; value?: Detail }>()
  const { expire, saved } = d
  useEffect(() => {
    if (!enabled) return
    let live = true
    cognitiveApi
      .node(point.id)
      .then((info) => {
        if (live) setResponse({ id: point.id, value: info?.id === point.id ? info : undefined })
      })
      .catch((error) => {
        if (!live) return
        if (error?.status === 401) expire()
        else setResponse({ id: point.id })
      })
    return () => {
      live = false
    }
  }, [point.id, saved, expire, enabled])
  const result = response?.id === point.id ? response : undefined
  const source = d.graph.nodes.find((n) => n.id === point.id) ?? point
  const local = localDetail(source, d.graph, tags)
  const data = result?.value
  const detail: Detail = {
    ...local,
    domain,
    domain_label: d.related.find((s) => s.domain === domain)?.domain_label,
    ...data,
    name: nodeName(data?.name || point.name),
    prerequisites: data?.prerequisites ?? local.prerequisites,
    dependents: data?.dependents ?? local.dependents,
  }
  if (classify(source, d.summary?.total_steps) === "unseen") {
    detail.visited = false
    detail.mastery = null
  }
  return { detail, loading: enabled && !result, approximate: !!result && !data }
}

export function PointActions({
  detail,
  task,
  compact = false,
  loading,
  onAsk,
}: {
  detail: Detail
  task?: DailyTaskItem
  compact?: boolean
  loading: boolean
  onAsk?: () => void
}) {
  const { setTinaContextLabel, openTinaWithPrompt } = useUI()
  const status = classify(detail)
  const evidence = evidenceText(detail.local_evidence ?? detail)
  const label = domainName(detail.domain, detail.domain_label) + " · " + detail.name
  const weak = detail.prerequisites.filter((n) => classify(n) !== "mastered").map((n) => nodeName(n.name))
  function ask(action: string) {
    onAsk?.()
    setTinaContextLabel(label, "page")
    openTinaWithPrompt(
      [label, labels[status], evidence, weak.length ? "待巩固前置 " + weak.join("、") : "", action]
        .filter(Boolean)
        .join("。"),
    )
  }
  const count = detail.matched_question_count
  const tag = detail.matched_tags?.[0] || detail.name
  const noQuestions = count === 0 && !task
  return (
    <div className={compact ? "flex flex-wrap items-center gap-2" : "grid gap-2"}>
      {noQuestions ? (
        <>
          <p className="w-full text-small text-ink-soft">本地题库里暂时没有「{detail.name}」的相关题目。</p>
          <Button
            size="sm"
            shape="pill"
            onClick={() => ask("请先精讲核心，再出 1～3 道递进摸底题，等我独立作答。")}
          >
            让 Tina 讲一遍并出题
          </Button>
          <Button variant="secondary" size="sm" asChild>
            <Link to="/library">去资料页上传/出题</Link>
          </Button>
        </>
      ) : task ? (
        <Button size="sm" shape="pill" asChild>
          <Link to={resolveTaskRoute(task)}>{compact ? "去完成" : "去完成今日任务"}</Link>
        </Button>
      ) : loading ? (
        <Button size="sm" disabled>
          匹配中…
        </Button>
      ) : (
        <Button size="sm" shape="pill" asChild>
          <Link to={"/practice?tab=weak&tag=" + encodeURIComponent(tag)}>
            {status === "familiar" ? "去验证" : "去练题"}
            {!compact && count != null && `（${count} 题）`}
          </Link>
        </Button>
      )}
      {!noQuestions && (
        <Button
          size="sm"
          variant="secondary"
          onClick={() => ask("请从前置断点讲起，讲完只提供一道可选自测题。")}
        >
          {compact ? "问 Tina" : "让 Tina 讲解"}
        </Button>
      )}
      {!compact && (
        <>
          <Button
            variant="ghost"
            size="sm"
            onClick={() =>
              ask(
                "请用一两句追问或一道题核验当前判断。若只能在对话中核验，请提醒我继续作答后状态会自动更新。",
              )
            }
          >
            判断不准？让 Tina 核验
          </Button>
          <p className="text-caption text-ink-disabled">对话核验后，继续作答可自动更新状态。</p>
        </>
      )}
    </div>
  )
}

export function NodeDetailPanel({
  point,
  d,
  tags,
  stage,
  select,
  onAsk,
}: {
  point: Point
  d: Diagnosis
  tags: TagStats[]
  stage?: number
  select: (id: string) => void
  onAsk: () => void
}) {
  const { detail, loading, approximate } = usePointDetail(point, d.domain, d, tags)
  const status = classify(detail)
  const task = todayTask(d.tasks ?? [], point)
  const evidence = evidenceText(detail.local_evidence ?? detail)
  const confidence = detail.confidence
  function links(title: string, nodes: Point[]) {
    if (!nodes.length) return null
    return (
      <section className="py-4">
        <h4 className="mb-1 font-medium">
          {title}（{nodes.length}）
        </h4>
        {nodes.map((n) => (
          <button
            className="flex min-h-11 w-full items-center justify-between gap-2 rounded-sm text-left hover:bg-hover-soft focus-ring"
            key={n.id}
            onClick={() => select(n.id)}
          >
            <span className="break-all">{nodeName(n.name)}</span>
            <StateBadge status={classify(n, d.summary?.total_steps)} />
          </button>
        ))}
      </section>
    )
  }
  return (
    <div className="divide-y divide-line-light pb-6 text-[13.5px] tabular-nums md:px-4 max-md:text-[15px]">
      <section className="space-y-2 py-4">
        <h3 className="break-all text-[20px] font-semibold">{detail.name}</h3>
        <p className="text-ink-soft">
          {domainName(detail.domain, detail.domain_label)}
          {stage && " · 阶段 " + stage}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <StateBadge status={status} />
          {status !== "unseen" && "掌握度 " + percent(detail.mastery)}
          {task && <Badge variant="primary">已在今日</Badge>}
        </div>
      </section>
      <section className="space-y-2 py-4">
        <h4 className="font-medium">判断依据</h4>
        <p className="text-ink-soft">
          {evidence ||
            (loading
              ? "正在读取作答记录…"
              : status === "unseen"
                ? "本机暂无作答明细"
                : approximate
                  ? "本地明细暂不可用"
                  : "来自账号云端学习记录，本机暂无作答明细")}
        </p>
        {confidence != null && status !== "unseen" && (
          <p title={"置信度 " + confidence}>
            置信度{confidence >= 0.8 ? "较高" : confidence >= 0.5 ? "中等" : "较低"}
          </p>
        )}
        {approximate && (
          <p className="text-caption text-ink-disabled">
            根据现有先修关系和本地同名标签估算，题量以刷题页为准。
          </p>
        )}
      </section>
      {links("需要先掌握", detail.prerequisites)}
      {links("学完可解锁", detail.dependents)}
      <div className="pt-4">
        <PointActions detail={detail} task={task} loading={loading} onAsk={onAsk} />
      </div>
    </div>
  )
}
