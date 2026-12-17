import type { DailyTaskItem, TagStats } from "@/types"

export const domains: Record<string, string> = {
  higher_math: "高等数学",
  math: "数学基础",
  linear_algebra: "线性代数",
  probability: "概率统计",
  discrete_math: "离散数学",
  data_structure: "数据结构",
  c_lang: "C 语言",
  computer_org: "计算机组成原理",
  os: "操作系统",
  network: "计算机网络",
  database: "数据库原理",
  ml_intro: "机器学习导论",
  software_eng: "软件工程",
  physics: "物理学",
  univ_physics: "大学物理",
  circuit_analysis: "电路分析",
  analog_elec: "模拟电子",
  digital_elec: "数字电子",
  politics: "政治理论",
  accounting: "会计学",
  cet_english: "大学英语",
}
export const domainName = (id: string, label?: string) => label || domains[id] || id.replaceAll("_", " ")
export const nodeName = (id: string) => id.replace(/^[^:]+:/, "")
export const labels = {
  mastered: "真正掌握",
  familiar: "表面熟悉",
  risk: "存在风险",
  verify: "仍需验证",
  unseen: "未开始",
}
export type Status = keyof typeof labels
export const lvrLabels = {
  none: "结构稳固",
  normal: "结构稳固",
  low: "少量前置待补",
  warning: "少量前置待补",
  medium: "几处前置待补",
  high: "建议先回补前置",
  critical: "建议先回补前置",
}
export const percent = (value?: number | null, digits = 0) =>
  value == null ? "—" : (100 * value).toFixed(digits) + "%"

export interface Domain {
  domain: string
  domain_label?: string
  mastery_avg: number | null
  node_count: number
  visited_count: number
  user_related?: boolean
  total_steps?: number
}
export interface Summary {
  overall_mastery: number | null
  global_lvr: number
  lvr_level: keyof typeof lvrLabels
  total_steps: number
  last_active_node?: string
  updated_at?: string
  domain_summary: Domain[]
}
export interface Evidence {
  correct: number
  wrong: number
  unknown: number
  last_answered_at?: string
}
interface Score {
  mastery: number | null
  visited?: boolean
  status?: Status
  attempts?: number
  confidence?: number
}
export interface Point extends Score, Partial<Evidence> {
  id: string
  name: string
  exam_weight?: number
}
export interface Detail extends Point {
  domain: string
  domain_label?: string
  local_evidence?: Evidence
  matched_question_count?: number
  matched_tags?: string[]
  prerequisites: Point[]
  dependents: Point[]
}
export interface Edge {
  source: string
  target: string
  weight?: number
}
export interface Graph {
  domain: string
  domain_label?: string
  updated_at?: string
  nodes: Point[]
  edges: Edge[]
  next_nodes: (Pick<Point, "id" | "name" | "mastery"> & { reason: string; kind: string })[]
}
export interface Gap extends Score {
  node_id: string
  name: string
  domain: string
  child_count?: number
  prereq_ids?: string[]
}
export interface Vulnerability extends Gap {
  vulnerability_score: number
  weak_prereqs: Pick<Gap, "node_id" | "name" | "mastery">[]
}
export interface Violation {
  parent_id: string
  parent_name: string
  parent_mastery: number | null
  child_id: string
  child_name: string
  child_mastery: number | null
  gap: number
  domain?: string
  suggestion?: string
}
export interface Sync {
  logged_in: boolean
  service_ok: boolean
  mode: "ok" | "sandbox_restricted" | "offline" | "paused"
  updated_at?: string
  last_synced_at?: string | null
  queued: number
  synced: number
  skipped_no_node: number
  skipped_unsupported_domain?: number
  failed: number
  session_result?: {
    status: "pending" | "synced" | "skipped" | "failed"
    updated_nodes: Pick<Point, "id" | "name">[]
    skipped_count: number
  }
}
export interface Check extends Partial<Sync> {
  covered_domains?: string[]
}
export type Kind = "prereq" | "familiar" | "risk"
export interface Finding extends Point {
  domain: string
  kind: Kind
  reason: string
  metric?: string
}

export function classify(point: Score, steps?: number, weak = false): Status {
  if (steps === 0 || point.visited === false || point.mastery == null) return "unseen"
  if (point.status && Object.hasOwn(labels, point.status)) return point.status
  if (point.attempts != null && point.attempts < 2) return "verify"
  if (point.mastery >= 0.7) return weak ? "familiar" : "mastered"
  return point.mastery < 0.6 ? "risk" : "verify"
}
export function todayTask(tasks: DailyTaskItem[], point: Point) {
  return tasks.find(
    ({ status, payload }) =>
      status === "pending" &&
      (payload?.node_id != null ? payload.node_id === point.id : payload?.tag === nodeName(point.id)),
  )
}
export function evidenceText(data?: Partial<Evidence>) {
  if (data?.correct == null || data.wrong == null || data.unknown == null) return ""
  const { correct, wrong, unknown } = data
  return correct + wrong + unknown
    ? `本地作答 ${correct + wrong + unknown} 题 · 对 ${correct} · 错 ${wrong} · 不会 ${unknown}`
    : ""
}
export function localDetail(point: Point, graph: Graph, tags: TagStats[]): Detail {
  const tag = tags.find((t) => t.tag === point.name || t.tag === point.id)
  const byId = new Map(graph.nodes.map((n) => [n.id, n]))
  const adjacent = (from: "target" | "source") =>
    graph.edges
      .filter((e) => e[from] === point.id)
      .flatMap((e) => byId.get(e[from === "target" ? "source" : "target"]) ?? [])
  return {
    ...point,
    domain: graph.domain,
    domain_label: graph.domain_label,
    prerequisites: adjacent("target"),
    dependents: adjacent("source"),
    matched_tags: tag ? [tag.tag] : [],
    local_evidence: tag
      ? { correct: tag.correct_count, wrong: tag.wrong_count, unknown: tag.unknown_count }
      : undefined,
  }
}
