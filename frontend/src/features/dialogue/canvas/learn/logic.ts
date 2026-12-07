/**
 * 学习画布的纯逻辑：排序 / 目录映射 / 关卡推导 / 本章进度存取。
 *
 * 画布组件只负责状态机与渲染，这里保持无 React 依赖，方便 vitest 直接测。
 * 目录字段沿用后端 `learning-path` 的 snake_case（key_points），
 * 到这里统一转成契约里的 `DocChapter` 形状（keyPoints）。
 */

import type { QuizSessionQuestion, StudyPlanLevel } from "@/types"
import type { DocLite } from "../types"

/** 画布内部用的章节：比 DocChapter 多一个「后端有没有真 id」标记（决定能否调计划/按章抽题） */
export type LearnChapter = {
  id: string
  title: string
  order: number
  keyPoints: string[]
  /**
   * 后端 learning-path 的 chapter.id 可能缺失（老资料/未入库章节）。
   * 缺失时用稳定占位 id 撑起 React key，但不能拿它调后端接口。
   */
  hasRealId: boolean
}

/** 画布大纲里的一「关」：来自学习计划，或降级时来自章节 keyPoints */
export type LearnLevel = {
  id: string
  index: number
  title: string
  points: string[]
  tip?: string | null
  questionCount: number
  source: "plan" | "keypoints"
}

/** 后端 learning-path 的章节形状（宽松一点，容忍缺字段） */
export type RawChapter = {
  id?: string | null
  title?: string | null
  order?: number | null
  key_points?: unknown
}

function toTime(iso?: string | null): number | null {
  if (!iso) return null
  const ms = new Date(iso).getTime()
  return Number.isNaN(ms) ? null : ms
}

/**
 * 资料网格排序：`updatedAt` 降序；没有/非法时间的排在最后，并保持原名单顺序。
 * 用稳定排序（带原下标兜底），壳层刷新后卡片不会乱跳。
 */
export function sortDocsByRecent(docs: DocLite[] | null | undefined): DocLite[] {
  const list = Array.isArray(docs) ? docs : []
  return list
    .map((doc, index) => ({ doc, index, time: toTime(doc.updatedAt) }))
    .sort((a, b) => {
      if (a.time === null && b.time === null) return a.index - b.index
      if (a.time === null) return 1
      if (b.time === null) return -1
      if (b.time !== a.time) return b.time - a.time
      return a.index - b.index
    })
    .map((item) => item.doc)
}

function cleanString(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

function cleanPoints(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.map(cleanString).filter((point) => point.length > 0)
}

/**
 * 目录映射：`key_points` → `keyPoints`，补缺省标题/章节号。
 * 后端没给 id 时用 `chapter-{order}-{index}` 占位，保证 React key 稳定且不撞。
 */
export function mapChapters(raw: RawChapter[] | null | undefined): LearnChapter[] {
  const list = Array.isArray(raw) ? raw : []
  return list.map((chapter, index) => {
    const order =
      typeof chapter.order === "number" && Number.isFinite(chapter.order)
        ? chapter.order
        : index + 1
    const realId = cleanString(chapter.id)
    const title = cleanString(chapter.title) || `第 ${index + 1} 章`
    return {
      id: realId || `chapter-${order}-${index}`,
      title,
      order,
      keyPoints: cleanPoints(chapter.key_points),
      hasRealId: realId.length > 0,
    }
  })
}

/**
 * 学习计划 → 关卡卡片。
 * 字段处理对齐 `features/quiz/StudyPlanPage.tsx`：`levels[].knowledge_point.title/points`，
 * 题数优先用后端补的 `question_count`，没有就数 `question_ids`。
 */
export function levelsFromPlan(
  plan: { levels?: StudyPlanLevel[] | null } | null | undefined,
): LearnLevel[] {
  const levels = Array.isArray(plan?.levels) ? plan!.levels : []
  return levels.map((level, index) => {
    const rawLevel = level as StudyPlanLevel | null | undefined
    const kp = rawLevel?.knowledge_point
    const points = cleanPoints(kp?.points)
    const questionCount =
      typeof rawLevel?.question_count === "number" && rawLevel.question_count >= 0
        ? rawLevel.question_count
        : Array.isArray(rawLevel?.question_ids)
          ? rawLevel.question_ids.length
          : 0
    const levelIndex =
      typeof rawLevel?.index === "number" && Number.isFinite(rawLevel.index)
        ? rawLevel.index
        : index
    return {
      id: `plan-${levelIndex}-${index}`,
      index: levelIndex,
      title: cleanString(kp?.title) || `第 ${index + 1} 关`,
      points,
      tip: typeof kp?.tip === "string" ? kp.tip : null,
      questionCount,
      source: "plan" as const,
    }
  })
}

/**
 * 计划还没就绪（生成中/失败/没有章节 id）时的降级：把章节 keyPoints 一关一条列出来。
 * 章节完全没有要点时兜底给一关「本章综合练习」，避免大纲空白。
 */
export function levelsFromKeyPoints(
  chapter: Pick<LearnChapter, "id" | "keyPoints">,
): LearnLevel[] {
  const points = cleanPoints(chapter.keyPoints)
  if (points.length === 0) {
    return [
      {
        id: `kp-${chapter.id}-all`,
        index: 0,
        title: "本章综合练习",
        points: [],
        tip: null,
        questionCount: 0,
        source: "keypoints",
      },
    ]
  }
  return points.map((point, index) => ({
    id: `kp-${chapter.id}-${index}`,
    index,
    title: point,
    points: [],
    tip: null,
    questionCount: 0,
    source: "keypoints" as const,
  }))
}

export function isPlanPending(plan: { status?: string | null } | null | undefined): boolean {
  const status = plan?.status
  return status === "pending" || status === "generating"
}

export function isPlanReady(plan: { status?: string | null; levels?: unknown } | null | undefined): boolean {
  return plan?.status === "ready" && Array.isArray(plan.levels) && plan.levels.length > 0
}

// ─── 本章过关进度（localStorage） ──────────────────────────

export const CHAPTER_PROGRESS_PREFIX = "zhishi.learn.chapter-progress:"

/** key 里同时带 docId 与 chapterId：换书同章号也不会串进度 */
export function chapterProgressKey(docId: string, chapterId: string): string {
  return `${CHAPTER_PROGRESS_PREFIX}${docId}:${chapterId}`
}

type ChapterProgressPayload = {
  passed: number[]
  updatedAt: string
}

function normalizePassed(value: unknown): number[] {
  if (!Array.isArray(value)) return []
  const set = new Set<number>()
  for (const item of value) {
    if (typeof item === "number" && Number.isInteger(item) && item >= 0) set.add(item)
  }
  return [...set].sort((a, b) => a - b)
}

/** 读本章已通过的关卡下标；localStorage 不可用/内容坏掉时一律当没进度，不抛错 */
export function readChapterProgress(docId: string, chapterId: string): number[] {
  try {
    const raw = localStorage.getItem(chapterProgressKey(docId, chapterId))
    if (!raw) return []
    const parsed = JSON.parse(raw) as { passed?: unknown } | null
    return normalizePassed(parsed?.passed)
  } catch {
    return []
  }
}

/** 写本章已通过的关卡下标（写失败只影响本机续做，不影响本次学习） */
export function writeChapterProgress(
  docId: string,
  chapterId: string,
  passed: number[],
): ChapterProgressPayload {
  const payload: ChapterProgressPayload = {
    passed: normalizePassed(passed),
    updatedAt: new Date().toISOString(),
  }
  try {
    localStorage.setItem(chapterProgressKey(docId, chapterId), JSON.stringify(payload))
  } catch {
    /* localStorage 满/被禁用：忽略 */
  }
  return payload
}

// ─── 过关测试 ─────────────────────────────────────────────

/**
 * 从会话里挑出「画布内嵌做题能直接作答」的题。
 *
 * - 单选：必须有 options，否则没有可点的选项；
 * - 填空/简答/应用：走 `QuizQuestionInput` 的输入框，可以答；
 * - 多选/自定义：内嵌小测不展开（多选的提交载荷与选项互斥逻辑不同），先跳过。
 */
export function pickAnswerableQuestions(
  questions: QuizSessionQuestion[] | null | undefined,
): QuizSessionQuestion[] {
  if (!Array.isArray(questions)) return []
  return questions.filter((question) => {
    if (!question || typeof question.question_id !== "string") return false
    const type = question.question_type || "single_choice"
    if (type === "single_choice") {
      return Array.isArray(question.options) && question.options.length > 0
    }
    return type === "fill_blank" || type === "short_answer" || type === "application"
  })
}

/** 全部答对才通过：题数必须对得上，避免「没答完」被误判 */
export function allAnswersCorrect(statuses: string[], total: number): boolean {
  if (total <= 0) return false
  if (statuses.length !== total) return false
  return statuses.every((status) => status === "correct")
}

/** 错误信息压成一行短句，画布卡片里不铺一大段后端原文 */
export function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error ?? "")
  const text = message.trim() || "未知错误"
  return text.length > 120 ? `${text.slice(0, 120)}…` : text
}
