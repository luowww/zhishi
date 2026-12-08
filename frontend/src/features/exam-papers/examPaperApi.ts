import { request } from "@/lib/api"

export type ExamPaperSummary = {
  id: string
  document_id: string
  title: string
  subject?: string | null
  document_name?: string
  status: string
  imported_at?: string | null
}

export type ExamPaperQuestion = {
  id: string
  stem: string
  question_type: string
  options?: { key: string; text: string }[] | null
  answer?: string
  explanation?: string | null
  material_id?: string | null
  sub_index?: number | null
  material?: ExamPaperMaterial | null
}

export type ExamPaperMaterial = {
  id: string
  kind: string
  title?: string | null
  content?: string | null
  pages?: number[]
  audio_ref?: string | null
}

export type ExamPaperSection = {
  part_index: number
  kind: string
  title: string
  material: ExamPaperMaterial | null
  listening_ref?: string | null
  questions: ExamPaperQuestion[]
}

export type ExamPaperDetail = ExamPaperSummary & {
  sections: ExamPaperSection[]
  question_count: number
}

export const examPaperApi = {
  list() {
    return request<{ papers: ExamPaperSummary[]; total: number }>("GET", "/api/v1/exam-papers")
  },
  get(documentId: string) {
    return request<ExamPaperDetail>("GET", `/api/v1/exam-papers/${encodeURIComponent(documentId)}`)
  },
}

