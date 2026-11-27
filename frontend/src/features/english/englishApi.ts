import { request } from "@/lib/api"
import type { EntityExtensions } from "@/types"

/**
 * 英语插件专属接口的薄封装。
 *
 * 放在 features 而不是 lib/api.ts：**核心 API 客户端不认识任何具体插件**，
 * 插件专属 UI 自己知道要调哪几个插件接口（见 docs/插件开发手册.md 第 9 节）。
 */

export type EnglishPaperSummary = {
  paper_id: string
  document_id?: string
  title: string
  kind?: string
  audio_count?: number
  created_at?: string
  updated_at?: string
}

export type EnglishPaperEntity = {
  paper_id: string
  title?: string
  /** 卷子数据在 extensions.<plugin>.paper 里，交给通用渲染器画 */
  extensions?: EntityExtensions | null
}

export type EnglishPaperAudio = {
  id: string
  label?: string
  src: string
  mime?: string
  size?: number
}

export const englishApi = {
  listPapers() {
    return request<{ papers: EnglishPaperSummary[]; total: number }>(
      "GET",
      "/api/v1/plugins/english/papers",
    )
  },

  getPaper(paperId: string) {
    return request<EnglishPaperEntity>(
      "GET",
      `/api/v1/plugins/english/papers/${encodeURIComponent(paperId)}`,
    )
  },

  /** 把已经上传到知识库的文档登记成卷子（幂等：同一份文档只建一份） */
  createPaper(data: { document_id: string; title?: string; kind?: string }) {
    return request<{ paper_id: string; paper: EnglishPaperSummary }>(
      "POST",
      "/api/v1/plugins/english/papers",
      data,
    )
  },

  deletePaper(paperId: string) {
    return request<{ deleted: boolean; paper_id: string }>(
      "DELETE",
      `/api/v1/plugins/english/papers/${encodeURIComponent(paperId)}`,
    )
  },

  uploadAudio(paperId: string, file: File, label?: string) {
    const form = new FormData()
    form.append("file", file)
    if (label) form.append("label", label)
    return request<{ audio: EnglishPaperAudio; paper_id: string }>(
      "POST",
      `/api/v1/plugins/english/papers/${encodeURIComponent(paperId)}/audio`,
      form,
      true,
    )
  },
}
