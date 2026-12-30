// 竹渐 Web 端 · 全局类型定义

import type { LucideIcon } from "lucide-react"

/** 导航项 */
export interface NavItem {
  label: string
  to: string
  icon: LucideIcon
  badge?: string | number
  /** 只在该路径精确命中时高亮（如 /quiz 不应把 /quiz/practice 也算作自己的子页） */
  end?: boolean
}

/** 导航分组 */
export interface NavGroup {
  title: string
  items: NavItem[]
}

/** 笔记 */
export interface Note {
  id: string
  title: string
  excerpt: string
  tags: string[]
  updatedAt: string
  wordCount: number
  source: "manual" | "doc" | "ai"
  hasAISummary: boolean
  organized: boolean
  isDraft?: boolean
  category?: string
  /** 后端 note 字段（tip 等来源） */
  content_md?: string
  document_id?: string | null
  note_type?: string
  created_at?: string
  page_number?: number
}

/** 知识库文档 */
export interface KnowledgeDoc {
  id: string
  name: string
  type: "pdf" | "txt" | "md" | "docx" | "image" | "ocr"
  tags: string[]
  /** 资料分类：exam_paper 等；空表示未识别 */
  material_kind?: string | null
  material_kind_title?: string | null
  /** 资料类型识别状态：pending=网络失败，已进待补队列 */
  material_kind_status?: string | null
  material_kind_error?: string | null
  status: "indexed" | "processing" | "failed" | "pending" | "blocked"
  segment_status?: string
  question_gen_status?: string
  ocr_status?: string
  ocr_current_page?: number
  ocr_total_pages?: number
  parse_reason?: string | null
  is_scanned_pdf?: boolean
  pdf_page_count?: number
  warning?: string
  questionCount?: number
  zone?: string
  group_id?: string | null
  /** 公开资料（官方书架）来源标识；普通上传为空 */
  public_item_id?: string | null
  public_item_version?: string | null
  wordCount: number
  updatedAt: string
}

/** 通用后台作业（services/jobs.py）：进度与结果统一走 /api/v1/jobs */
export interface ActiveJob {
  id: string
  kind: string
  title: string
  document_id?: string | null
  status: "queued" | "running" | "done" | "failed" | "cancelled"
  message?: string | null
  progress?: number | null
  result?: Record<string, unknown> | null
  error?: string | null
  created_at?: string
  updated_at?: string
}

export interface ActiveParseTask {
  id: string
  name: string
  file_type: string
  status: string
  is_scanned_pdf: boolean
  /** 是否真的在走 MinerU OCR（导入书本包时 is_scanned_pdf 会继承，但正文已经有了） */
  using_ocr?: boolean
  parse_reason?: string | null
  collection_id?: string | null
  collection_name?: string | null
  zone?: string | null
  updated_at?: string
}

export interface DocumentGroupStats {
  total: number
  answered: number
  correct: number
  wrong: number
  unknown: number
}

export interface DocumentGroupItem {
  id: string
  name: string
  description?: string | null
  collection_id?: string | null
  cover_document_id?: string | null
  doc_count: number
  stats: DocumentGroupStats
  created_at?: string | null
  updated_at?: string | null
}

export interface DocumentGroupDetail extends DocumentGroupItem {
  documents: KnowledgeDoc[]
  tags: string[]
}

/** 学习技能掌握度 */
export interface SkillMastery {
  name: string
  mastery: number // 0-100
  status: "mastered" | "practicing" | "pending"
}

/** 学习路径任务 */
export interface PathTask {
  id: string
  order: number
  name: string
  priority: number
  estimatedMinutes: number
  readiness: "high" | "medium" | "low"
  currentMastery: number
  learningReadiness: number
  prerequisites: string[]
  reason: string
  suggestion: string[]
}

/** 图谱节点 */
export interface GraphNode {
  id: string
  label: string
  type: "tag" | "doc" | "knowledge" | "goal"
  x: number
  y: number
  size: number
  related: string[]
}

/** 图谱连线 */
export interface GraphEdge {
  from: string
  to: string
}

/** 引用片段（聊天 / 刷题 / 辅导） */
export interface Citation {
  doc_id: string
  segment_id?: string | null
  title?: string | null
  char_start?: number | null
  char_end?: number | null
  snippet?: string | null
}

/** 知识库分区 */
export interface KbCollection {
  id: string
  name: string
  zone: "study" | "life"
  description?: string | null
  dataset_id?: string | null
  is_default?: boolean
  created_at?: string
  updated_at?: string
}

/** 文档分段 */
export interface DocumentSegment {
  id: string
  document_id: string
  order_index: number
  title?: string | null
  content: string
  char_start: number
  char_end: number
  created_at?: string
}

/** 题目选项 */
export interface QuestionOption {
  key: string
  text: string
}

/** 插件扩展槽里的音频项：有 src 就播音频文件，没有就用浏览器 TTS 朗读 text */
export interface EntityAudio {
  label?: string
  /** 音频地址（真人录音 / 云端 TTS）；为空时退回浏览器 speechSynthesis */
  src?: string
  /** 要朗读的文本 */
  text?: string
  /** BCP-47，如 en-US */
  lang?: string
}

/** 插件扩展槽里的词条（点一下发音） */
export interface EntityWord {
  word: string
  phonetic?: string
  meaning?: string
  audio?: EntityAudio
  /** 词典接口地址；点开词条时才请求（钩子里不查，避免首屏卡住） */
  dictUrl?: string
}

/** 插件扩展槽里的词典卡 */
export interface EntityDict {
  word: string
  phonetic?: string
  meanings?: string[]
  examples?: string[]
}

/** 卷子里的一段听力音频（插件自己的接口下发的地址） */
export interface EntityPaperAudio {
  id: string
  label?: string
  /** 相对路径，前端拼 getApiBase() 后播放 */
  src: string
  mime?: string
  size?: number
}

/** 卷面的一页（纯文本，前端按行渲染并挂单词 tooltip） */
export interface EntityPaperPage {
  number: number
  title?: string
  text: string
}

/** 卷子里的一道题：不含答案/解析（判题接口才会给） */
export interface EntityPaperQuestion {
  id: string
  stem: string
  question_type?: string
  options?: QuestionOption[]
  difficulty?: number | null
  tags?: string[]
  material_id?: string | null
  sub_index?: number | null
  chapter_id?: string | null
  user_answer_status?: string | null
  attempt_count?: number
  /** 题目自己的插件扩展（发音按钮 / 生词），由 question.presented 钩子填 */
  extensions?: EntityExtensions | null
}

/** 英语卷子（extensions.<plugin>.paper）：卷面 + 听力 + 题目，全部由插件产出 */
export interface EntityPaper {
  paper_id: string
  document_id?: string
  title: string
  /** exam=真题 / exercise=练习 / listening=纯听力 */
  kind?: string
  created_at?: string
  audio?: EntityPaperAudio[]
  pages?: EntityPaperPage[]
  questions?: EntityPaperQuestion[]
  answer_key?: Record<string, string>
  /** 卷面正文太长被截断（避免一个 JSON 塞下整本书） */
  truncated?: boolean
  stats?: {
    page_count?: number
    question_count?: number
    answered_count?: number
    audio_count?: number
  }
}

/** 图文卡底部的一个按钮（点击新开标签页） */
export interface EntityCardAction {
  label: string
  url: string
}

/**
 * 插件扩展槽里的图文卡：标题 + Markdown 正文 + 配图 + 底部按钮。
 *
 * 物理/化学/历史这类「一张图 + 一段解释 + 几个跳转」的展示需求都能塞进这个键，
 * 插件不用再为每种形态各要一个键。
 */
export interface EntityCard {
  title?: string
  /** Markdown 正文（支持 $公式$，走 MarkdownWithMath） */
  body?: string
  /** 图床相对路径（前端拼 getApiBase() 后加载） */
  image?: string
  actions?: EntityCardAction[]
}

/** 图表里的一个数据点 */
export interface EntityChartPoint {
  x: number
  y: number
}

/** 图表里的一条序列（一条折线 / 一组柱子 / 一堆散点） */
export interface EntityChartSeries {
  name: string
  points: EntityChartPoint[]
}

/** 插件扩展槽里的图表：折线 / 柱状 / 散点 */
export interface EntityChart {
  kind: "line" | "bar" | "scatter"
  series: EntityChartSeries[]
  xLabel?: string
  yLabel?: string
}

/** 插件扩展槽里的外链胶囊 */
export interface EntityLink {
  label: string
  url: string
  /** 决定图标：视频 / 文档 / 练习 */
  kind?: "video" | "doc" | "exercise"
}

/**
 * 单个插件的扩展数据。
 *
 * 前端不认识具体插件，只按这些固定键渲染（见 components/blocks/EntityExtensions.tsx）。
 * 插件想出新花样时，要么复用已有键，要么在这里加一个新键 + 一个内置渲染器。
 */
export interface EntityExtensionData {
  audio?: EntityAudio[]
  words?: EntityWord[]
  dict?: EntityDict
  paper?: EntityPaper
  /** 图文卡（标题 + Markdown 正文 + 配图 + 按钮） */
  card?: EntityCard
  /** 折线 / 柱状 / 散点图 */
  chart?: EntityChart
  /** 外链胶囊（视频 / 文档 / 练习） */
  links?: EntityLink[]
  [key: string]: unknown
}

/** 实体（题目/材料/tip/消息）上的插件扩展槽：{plugin_id: data} */
export type EntityExtensions = Record<string, EntityExtensionData>

/** 题目 */
export interface Question {
  id: string
  stem: string
  question_type: string
  options?: QuestionOption[]
  answer?: string
  explanation?: string | null
  tags?: string[]
  source_type?: string
  document_id?: string | null
  collection_id?: string | null
  chapter_id?: string | null
  created_at?: string
  /** 难度 1=简单 2=中等 3=困难；老题为 null/缺省（未标注） */
  difficulty?: number | null
  user_answer_status?: "correct" | "wrong" | "unknown" | null
  attempt_count?: number
  material_id?: string | null
  sub_index?: number | null
  material?: QuizQuestionMaterial | null
  /** 插件扩展槽（英文题的发音按钮、生词等），由后端插件钩子填 */
  extensions?: EntityExtensions | null
}

/** 题目列表（含做题统计） */
export interface QuestionListResult {
  questions: Question[]
  total: number
  document_id?: string | null
  collection_id?: string | null
  answered_count?: number
  correct_count?: number
  wrong_count?: number
  unknown_count?: number
  best_streak?: number
}

/** 单题的一次作答记录 */
export interface QuestionAnswerRecord {
  id: string
  session_id?: string | null
  status: string
  user_answer?: string | null
  ai_reason?: string | null
  grade_method?: string | null
  /** 拍照作答的图片（上传 id） */
  attachments?: string[]
  time_spent_seconds?: number | null
  answered_at?: string | null
}

/** 单题累计统计 */
export interface QuestionHistoryStats {
  attempt_count: number
  correct_count: number
  wrong_count: number
  unknown_count: number
  accuracy_rate?: number | null
  current_streak?: number
  last_status?: string | null
  last_answered_at?: string | null
}

/** 题目来源（一道题可来自多个文档） */
export interface QuestionProvenanceItem {
  document_id?: string | null
  document_name?: string | null
  page_number?: number | null
  chapter_id?: string | null
  excerpt?: string | null
}

/** 材料题里的一道小题（详情页做子题切换用） */
export interface QuestionMaterialSibling {
  id: string
  sub_index?: number | null
  question_type?: string | null
  difficulty?: number | null
  stem: string
}

/** 单题详情（题目 + 统计 + 历次作答 + 来源） */
export interface QuestionHistory {
  question: Question
  stats: QuestionHistoryStats
  answers: QuestionAnswerRecord[]
  provenance: QuestionProvenanceItem[]
  /** 题目所属材料的正文（材料题才有；详情页只显示一次，子题在其下切换） */
  material?: QuizQuestionMaterial | null
  /** 同一材料下的全部小题（按 sub_index 排） */
  material_questions?: QuestionMaterialSibling[]
}
export interface AnswerParam {
  key: string
  label: string
  type: "text" | "number" | "textarea"
}

export interface QuizSessionQuestion {
  question_id: string
  order_index: number
  stem: string
  question_type: string
  options?: QuestionOption[]
  source_type?: string
  html_content?: string | null
  answer_params?: string | null
  /** 材料题：所属材料 + 子题序号（从 1 起） */
  material_id?: string | null
  sub_index?: number | null
  material?: QuizQuestionMaterial | null
  last_time_spent_seconds?: number | null
  /** 本会话里这题是否已答：用于定位「第一道未答题」 */
  answered?: boolean
  /** 插件扩展槽（英文题的发音按钮 / 生词），由后端插件钩子填 */
  extensions?: EntityExtensions | null
}

export interface QuizQuestionMaterial {
  id: string
  kind: string
  title?: string | null
  content?: string | null
  pages?: number[]
  chapter_id?: string | null
}

/** 刷题会话摘要（历史列表用，不含题目详情） */
export interface QuizSessionSummary {
  id: string
  title?: string | null
  status: "active" | "completed" | string
  document_id?: string | null
  document_name?: string | null
  total_questions: number
  answered_count: number
  started_at?: string | null
  finished_at?: string | null
}

/** 刷题会话 */
export interface QuizSession {
  id: string
  title?: string | null
  status: "active" | "completed" | string
  document_id?: string | null
  document_name?: string | null
  collection_id?: string | null
  group_id?: string | null
  total_questions: number
  answered_count: number
  /** 做题游标：用户当前做到第几题（多端对齐位置） */
  progress_index?: number
  /** 作答方式：instant=每题即时判题；deferred=答完统一结算 */
  mode?: "instant" | "deferred" | string
  started_at?: string | null
  finished_at?: string | null
  questions: QuizSessionQuestion[]
}

/** 单题作答结果 */
export interface QuizAnswerResult {
  question_id: string
  status: "correct" | "wrong" | "unknown" | "partial" | string
  correct_answer?: string | null
  explanation?: string | null
  citation?: Citation | null
  grade_method?: "string" | "ai" | string | null
  string_match_status?: string | null
  ai_reason?: string | null
  /** 拍照作答的图片（上传 id） */
  attachments?: string[]
  answered_count: number
  total_questions: number
  session_status: string
  current_streak?: number
  completed_tasks?: Array<{ id: string; title: string }>
}

/** 每题「思路/灵感」条目（只增不改，按时间排序） */
export interface QuestionNote {
  id: string
  title?: string | null
  content_md?: string | null
  question_id?: string | null
  document_id?: string | null
  created_at?: string | null
}

/** 错题回顾项 */
export interface QuizReviewItem {
  question_id: string
  stem: string
  user_answer?: string | null
  status: "wrong" | "unknown" | string
  correct_answer: string
  explanation?: string | null
  citation?: Citation | null
  /** 拍照作答的图片（上传 id） */
  attachments?: string[]
}

/** 刷题结果汇总 */
export interface QuizResults {
  session_id: string
  status: string
  total_questions: number
  correct_count: number
  wrong_count: number
  unknown_count: number
  /** 部分正确（AI 判题给出 partial）：视频/填空类答案常有 */
  partial_count?: number
  /** 已作答 = correct + wrong + unknown + partial */
  answered_count?: number
  /** 未作答 = total_questions - answered_count */
  unanswered_count?: number
  items: QuizReviewItem[]
}

/** 学习分析统计 */
export interface DocumentStats {
  total: number
  indexed: number
  processing: number
  failed: number
  study_zone: number
  with_questions: number
}

export interface QuestionStats {
  total: number
  answered: number
  correct: number
  wrong: number
  unknown: number
  accuracy_rate: number | null
}

export interface DocumentProgress {
  document_id: string
  document_name: string
  question_total: number
  answered_count: number
  correct_count: number
  wrong_count: number
  unknown_count: number
  accuracy_rate: number | null
}

export interface RecentSession {
  id: string
  document_id?: string | null
  document_name?: string | null
  status: string
  total_questions: number
  answered_count: number
  started_at?: string | null
  finished_at?: string | null
}

export interface RecentAnswer {
  question_id: string
  stem: string
  status: string
  document_id?: string | null
  document_name?: string | null
  answered_at?: string | null
}

export interface LearningStats {
  documents: DocumentStats
  questions: QuestionStats
  document_progress: DocumentProgress[]
  recent_sessions: RecentSession[]
  recent_answers: RecentAnswer[]
}

/** Tag 维度统计 */
export interface TagStats {
  tag: string
  question_type: string
  correct_count: number
  wrong_count: number
  unknown_count: number
  total_attempts: number
  accuracy_rate: number | null
}

export interface TagStatsResult {
  by_tag: TagStats[]
  by_question_type: TagStats[]
}

/** 学习时长（活跃心跳 + 刷题时长，今日 + 累计） */
export interface ActivityStats {
  today_active_seconds: number
  total_active_seconds: number
  today_quiz_seconds: number
  total_quiz_seconds: number
  due_review_count: number
  unorganized_doc_count: number
}

/** 打卡热力图单日 */
export interface HeatmapDay {
  date: string
  seconds: number
}

/** 打卡统计（累计天数 / 连续 / 热力图） */
export interface StreakStats {
  active_days: number
  current_streak: number
  best_streak: number
  heatmap: HeatmapDay[]
}

/** 成就 */
export interface Achievement {
  id: string
  name: string
  description: string
  icon: string
  target: number
  progress: number
  unlocked: boolean
  unlocked_at?: string | null
}

export interface AchievementList {
  achievements: Achievement[]
  newly_unlocked: string[]
}

/** 学习计划 */
export interface StudyPlan {
  id: string
  title: string
  goal?: string | null
  task_count: number
  done_count: number
  created_at?: string | null
}

export interface PlanTask {
  id: string
  plan_id: string
  title: string
  due_date?: string | null
  done: boolean
  position: number
  completed_at?: string | null
  created_at?: string | null
}

/** 学习报告 */
export interface LearningReport {
  id: string
  report_id?: string
  title: string
  content_md: string
  content?: string | null
  summary?: string | null
  collection_id?: string | null
  note_type?: string
  created_at?: string | null
}

export interface LearningReportList {
  reports: LearningReport[]
  total: number
}

/** 针对训练 */
export interface WeakTag {
  tag: string
  wrong_count: number
  correct_count: number
  accuracy_rate: number | null
}

export interface TargetedTrainingResult {
  session: QuizSession
  weak_tags: WeakTag[]
  question_ids: string[]
  report_id?: string | null
  rationale?: string | null
  agent_session_id?: string | null
}

export interface TargetedTrainingActiveSession {
  session_id: string
  report_id?: string | null
  answered_count: number
  total_questions: number
  agent_session_id?: string | null
  status: string
}

/** 辅导消息 */
export interface TutorMessage {
  role: "user" | "assistant" | string
  content: string
  reasoning_content?: string
  /** 用户消息附带的图片（上传 id） */
  attachments?: string[]
  created_at?: string
}

/** 辅导会话 */
export interface TutorSession {
  id: string
  question_id: string
  document_id?: string | null
  segment_id?: string | null
  quiz_answer_id?: string | null
  status: string
  question_stem?: string | null
  segment_context?: {
    segment_id?: string
    title?: string
    snippet?: string
  } | null
  messages: TutorMessage[]
  created_at?: string
  updated_at?: string
}

/** 文档页（出题页） */
export interface DocumentPage {
  page_number: number
  title: string
  preview: string
  char_start: number
  char_end: number
  content_length: number
  has_builtin_questions: boolean
  is_key_page: boolean
  segment_id?: string | null
  preview_mode?: "pdf" | "markdown" | "text"
  file_type?: string | null
  question_count?: number
}

export interface DocumentPageList {
  document_id: string
  document_name: string
  total_pages: number
  has_page_markers: boolean
  preview_mode?: "pdf" | "markdown" | "text"
  file_type?: string | null
  has_raw_file?: boolean
  pages: DocumentPage[]
}

export interface DocumentPageDetail extends DocumentPage {
  content: string
}

export interface DocumentContentMeta {
  doc_id: string
  file_name?: string
  content: string
  file_type?: string
  preview_mode?: "pdf" | "docx" | "text" | "markdown"
  has_raw_file?: boolean
  is_scanned_pdf?: boolean
  parse_reason?: string | null
  mock?: boolean
  pdf_page_count?: number
  warning?: string
}

export interface LearningPathChapter {
  id?: string
  title: string
  order: number
  key_points: string[]
  /** Tina 验收：true=已学过，false/缺省=未学过 */
  learned?: boolean
}

export interface LearningPathResult {
  document_id: string
  status: "missing" | "pending" | "generated" | "failed" | string
  title?: string | null
  chapters: LearningPathChapter[]
}

export interface PageQuestionResult {
  document_id: string
  page_numbers: number[]
  mode: string
  question_gen_status?: string
  questions_created: number
  questions_reused: number
  total_questions: number
}

/** 出题 Agent 进行中的任务 */
export interface QuestionGenJob {
  id: string
  document_id: string
  document_name: string
  status: string
  page_numbers: number[]
  questions_per_page: number
  submitted: number
  total_cap: number
  max_concurrency?: number
  agents?: { id: string; page?: number; status?: string; submitted?: number }[]
  started_at?: string
}

/** 对话消息 */
export interface ChatMessage {
  id: string
  role: "user" | "assistant"
  content: string
  time: string
  refs?: string[]
  citations?: Citation[]
  reasoning_content?: string
  /** 危机模式：助手回复用朱红 */
  crimson?: boolean
  /** /tina? 演出：思考默认展开，正文预换行 */
  glitch?: boolean
  /** 用户消息附带的图片（上传 id） */
  attachments?: string[]
  payload?: {
    /** 这轮回复用到了工具（后端入库；前端在「思考过程」那行右侧显示小图标） */
    tools_used?: boolean
    widgets?: Array<{
      question: {
        question_id: string
        stem: string
        question_type: string
        options?: QuestionOption[]
        source_type?: string
        html_content?: string | null
        answer_params?: string | null
        document_id?: string | null
        document_name?: string | null
        tags?: string[]
      }
      result?: QuizAnswerResult | null
      user_answer?: string | null
    }>
    onboarding?: Array<{
      type: string
      id?: string
      status?: string
      goal?: string
      nickname?: string
      role?: string
    }>
    tips?: Array<{
      id: string
      title?: string | null
      content_md?: string | null
      document_id?: string | null
      document_name?: string | null
      page_number?: number | null
      tags?: string[]
      note_type?: string
      created_at?: string | null
      updated_at?: string | null
    }>
    plots?: Array<{
      id: string
      title?: string | null
      expressions: string[]
      x_min: number
      x_max: number
    }>
    canvases?: Array<{
      id: string
      title?: string | null
      html: string
    }>
    /** 按出现顺序穿插的正文与卡片 */
    blocks?: Array<
      | { type: "text"; content: string }
      | {
          type: "tip"
          tip: {
            id: string
            title?: string | null
            content_md?: string | null
            document_id?: string | null
            document_name?: string | null
            page_number?: number | null
            tags?: string[]
          }
        }
      | {
          type: "widget"
          widget: NonNullable<ChatMessage["payload"]>["widgets"] extends (infer W)[] | undefined ? W : never
        }
      | {
          type: "onboarding"
          item: NonNullable<ChatMessage["payload"]>["onboarding"] extends (infer O)[] | undefined ? O : never
        }
      | {
          type: "plot"
          plot: {
            id: string
            title?: string | null
            expressions: string[]
            x_min: number
            x_max: number
          }
        }
      | {
          type: "canvas"
          canvas: {
            id: string
            title?: string | null
            html: string
          }
        }
    >
  }
}

export interface DailyTaskItem {
  id: string
  goal_id?: string | null
  for_date: string
  title: string
  description?: string | null
  kind: "upload" | "generate" | "quiz" | "learn" | string
  payload?: Record<string, unknown>
  checker: string
  status: "pending" | "completed" | "expired" | string
  href?: string | null
  action?: string
  due_at?: string | null
  completed_at?: string | null
  expired_at?: string | null
}

export interface TodayTasksResult {
  goal: {
    id: string
    text: string
    attributes?: Record<string, unknown> | null
    valid_until?: string | null
    status: string
  } | null
  tasks: DailyTaskItem[]
  pending_count: number
  expired_count?: number
  onboarding_session_id?: string | null
  completed_tasks?: Array<{ id: string; title: string }> | null
  day_complete?: boolean
  refill_pending?: boolean
}

export interface TaskHistoryResult {
  tasks: DailyTaskItem[]
  completed_tasks?: Array<{ id: string; title: string }> | null
}

export interface RestoreTaskResult {
  task: DailyTaskItem
  completed_tasks?: Array<{ id: string; title: string }> | null
}

/** 页面布局配置 */
export interface PageLayout {
  /** 主内容区最大宽度，px。null 表示全宽 */
  maxWidth?: number | null
  /** 是否显示右侧面板 */
  showRightPanel?: boolean
  /** 右侧面板标题 */
  rightPanelTitle?: string
}

// ─── 关卡式学习刷题（/quiz/study-plan/:planId）─────────────

/** 一关的知识点：title 是知识点名，points 是「你需要知道的关键点」 */
export interface StudyPlanDoubt {
  /** 疑惑插入点 id（d1/d2…，计划内稳定） */
  id: string
  /** 概念名（点它就提问） */
  label: string
  /** 学生一般卡在哪（Agent 写的一句提示） */
  why?: string | null
}

export interface StudyPlanDoubtEntry {
  question: string
  answer: string
  at?: string
}

export interface StudyPlanKnowledgePoint {
  title: string
  points: string[]
  tip?: string | null
  /** Agent 生成的疑惑插入点：关卡页渲染成可点概念，点了就问 */
  doubts?: StudyPlanDoubt[]
}

/** 一关 = 一个知识点 + 这一关要做的题（知识点 → 题目 交错编排） */
export interface StudyPlanSubpoint {
  title: string
  detail?: string | null
  question_ids?: string[]
}

export interface StudyPlanLevel {
  index: number
  knowledge_point: StudyPlanKnowledgePoint
  question_ids: string[]
  /** 本关再拆细的小点；题目挂到具体小点 */
  subpoints?: StudyPlanSubpoint[]
  /** 本关题数（后端补上的便捷字段） */
  question_count?: number
}

/** 学习进度（计划本身不可变，续做只看这个） */
export interface StudyPlanProgress {
  current_level: number
  level_total: number
  /** 已通关的关卡数 */
  cleared_levels: number
  status: "active" | "completed" | string
  /** 本轮剩余题目 id（队首就是当前该做的题） */
  queue: string[]
  /** 本轮已答对 */
  cleared: string[]
  /** {题目 id: 本关答错次数} */
  attempts: Record<string, number>
  /** 答疑记录：{关卡下标: {疑惑点 id / "free": [{question, answer, at}]}} */
  doubts?: Record<string, Record<string, StudyPlanDoubtEntry[]>>
  remaining: number
  /** true = 本关还没点「我记住了」，前端展示知识点卡片 */
  awaiting_knowledge: boolean
  next_question_id?: string | null
}

export interface ChapterStudyPlan {
  id: string
  document_id: string
  chapter_id: string
  chapter_title?: string | null
  status: "pending" | "generating" | "ready" | "failed" | string
  /** 生成中的子阶段：questions（正在出题）/ orchestrating（正在编排） */
  phase?: "questions" | "orchestrating" | string | null
  model?: string | null
  error?: string | null
  created_at?: string | null
  updated_at?: string | null
  /** 这份计划专属的 Tina 会话（生成成功时建好；学习页右侧挂它） */
  chat_session_id?: string | null
  levels: StudyPlanLevel[]
  progress?: StudyPlanProgress | null
  /** 当前关卡 */
  level?: StudyPlanLevel | null
  /** 当前该做的题（结构与 QuizSessionQuestion 一致，可直接喂给做题组件） */
  next_question?: QuizSessionQuestion | null
  completed: boolean
}

/** 关卡学习的一次作答结果：plan 全量 + 判题结果 */
export interface StudyPlanAnswerResult extends ChapterStudyPlan {
  answer: QuizAnswerResult
  /** 本关是否通过（队列清空） */
  level_cleared: boolean
  plan_completed: boolean
  next_question_id?: string | null
}
