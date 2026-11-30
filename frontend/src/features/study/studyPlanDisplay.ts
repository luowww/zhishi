import type { StudyPlanListItem } from "./types"

/** 学习卡片上要显示的四种状态 */
export type StudyPlanStage = "generating" | "active" | "completed" | "failed"

export const STAGE_LABEL: Record<StudyPlanStage, string> = {
  generating: "生成中",
  active: "进行中",
  completed: "已完成",
  failed: "生成失败",
}

/** 状态归并：completed 优先看 completed 字段，其次看 progress.status */
export function planStage(plan: StudyPlanListItem): StudyPlanStage {
  if (plan.completed || plan.progress?.status === "completed") return "completed"
  if (plan.status === "failed") return "failed"
  if (plan.status === "pending" || plan.status === "generating") return "generating"
  return "active"
}

/** 「书名 · 章节名」。后端还没给 document_title 时兜底，别让整行空掉。 */
export function planTitle(plan: StudyPlanListItem): string {
  const book = (plan.document_title || "").trim()
  const chapter = (plan.chapter_title || "").trim()
  if (book && chapter) return `${book} · ${chapter}`
  if (book) return book
  if (chapter) return chapter
  const docId = (plan.document_id || "").trim()
  return docId ? `资料 ${docId.slice(0, 8)}` : "未命名章节"
}

/** 「第 x/y 关」；已通关显示总关数；关卡还没生成出来时返回空串（这一段就不显示） */
export function planLevelText(plan: StudyPlanListItem): string {
  const total = Number(plan.progress?.level_total ?? 0)
  if (!Number.isFinite(total) || total <= 0) return ""
  if (planStage(plan) === "completed") return `共 ${total} 关`
  const raw = Number(plan.progress?.current_level ?? 0)
  const current = Math.min(Math.max((Number.isFinite(raw) ? raw : 0) + 1, 1), total)
  return `第 ${current}/${total} 关`
}

function pad(n: number): string {
  return String(n).padStart(2, "0")
}

/** 更新时间：刚刚 / x 分钟前 / x 小时前 / 昨天 / 3月8日 */
export function formatUpdatedAt(iso?: string | null): string {
  if (!iso) return "—"
  const ms = new Date(iso).getTime()
  if (Number.isNaN(ms)) return "—"
  const diff = Date.now() - ms
  if (diff < 0) return "刚刚"
  if (diff < 60_000) return "刚刚"
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`

  const d = new Date(ms)
  const now = new Date()
  if (diff < 2 * 86_400_000 && d.getDate() !== now.getDate()) {
    return `昨天 ${pad(d.getHours())}:${pad(d.getMinutes())}`
  }
  if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日`
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`
}

/** 卡片第二行：`第 2/4 关 · 3 小时前更新`；哪段没数据就省掉哪段，不留孤零零的分隔符 */
export function planMetaLine(plan: StudyPlanListItem): string {
  const updated = formatUpdatedAt(plan.updated_at)
  return [planLevelText(plan), updated === "—" ? "" : `${updated}更新`]
    .filter(Boolean)
    .join(" · ")
}

/** 编排来源，对应后端 `chapter_study_plans.model` */
export type StudyPlanSource = "agent-selection" | "llm-keypoints" | "rule-based"

export type PlanSourceNotice = {
  /** 一句话：这份安排是怎么排出来的 */
  title: string
  /** 说清后果，别让用户以为「要点重复关卡名」是产品本来的样子 */
  detail: string
}

/**
 * 兜底编排的提示；正常路径（模型检索选题）返回 null，界面上不显示任何东西。
 *
 * 后端有三级降级（`generate_plan`）：模型检索选题 → 模型只写关键点 → 规则版分桶。
 * 规则版的要点是 `build_levels` 拿**题目标签**拼的，第一条恒等于关卡名、也没有逐条
 * 详细说明；这几种以前在页面上长得一模一样，用户只会觉得「AI 排得很敷衍」。
 * 所以这里把来源翻成人话，让降级自己露出来。
 */
export function planSourceNotice(model?: string | null): PlanSourceNotice | null {
  const source = (model || "").trim()
  if (!source || source === "agent-selection") return null
  if (source === "rule-based") {
    return {
      title: "这份关卡是规则兜底排的",
      detail:
        "模型这次没排成：要点是从题目标签拼出来的（所以会跟关卡名重复），没有逐条详细说明，题目也没按知识点挑。",
    }
  }
  if (source === "llm-keypoints") {
    return {
      title: "这份关卡的题目是按标签规则分的",
      detail:
        "关键点由模型补写，但每关的题目是按题目标签硬分的，可能一关题目偏多、和要点对不齐。",
    }
  }
  // 出现没见过的取值时宁可说出来，也别装作一切正常
  return {
    title: "这份关卡不是模型挑题排的",
    detail: `编排来源：${source}。要点和题目可能没按知识点对齐。`,
  }
}
