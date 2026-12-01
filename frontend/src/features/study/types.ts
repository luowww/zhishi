/**
 * 学习首页用到的类型：`GET /api/v1/study-plans`（不带 document_id）返回的列表项。
 *
 * 这是「续做摘要」而不是完整的 ChapterStudyPlan：progress 只给首页要显示的
 * 第几关/共几关/状态/本轮剩几题，levels、next_question 之类要进章节页再取。
 */
export interface StudyPlanListItem {
  id: string
  document_id: string
  /** 后端新加的字段；老版本接口没有时前端兜底（见 studyPlanDisplay.planTitle） */
  document_title?: string | null
  chapter_title?: string | null
  /** pending / generating / ready / failed */
  status: "pending" | "generating" | "ready" | "failed" | string
  model?: string | null
  completed?: boolean
    /** 进阶挑战（中等+困难题）也过了 */
    advanced_completed?: boolean
  progress?: {
    /** 0 基下标 */
    current_level?: number | null
    level_total?: number | null
    /** active / completed */
    status?: string | null
    /** 本轮还剩几题 */
    remaining?: number | null
  } | null
  created_at?: string | null
  updated_at?: string | null
}
