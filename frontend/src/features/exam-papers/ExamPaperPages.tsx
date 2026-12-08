import { useEffect, useState } from "react"
import { Link } from "react-router-dom"
import { ArrowLeft, FileText, Loader2 } from "lucide-react"
import { AppShell } from "@/components/layout/AppShell"
import { PageHeader } from "@/components/blocks/PageHeader"
import { Badge } from "@/components/ui/badge"
import { examPaperApi, type ExamPaperSummary } from "./examPaperApi"

/** 主程序通用试卷列表：与学科插件无关。 */
export function ExamPaperListPage() {
  const [papers, setPapers] = useState<ExamPaperSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    examPaperApi
      .list()
      .then((res) => {
        if (!cancelled) setPapers(res.papers ?? [])
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : "加载试卷失败")
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [])

  return (
    <AppShell maxWidth={900}>
      <PageHeader title="试卷" subtitle="按原卷 section 排版，材料与题目共用主题库" />
      {loading ? (
        <div className="flex items-center gap-2 text-small text-ink-tertiary">
          <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2} />
          加载中…
        </div>
      ) : error ? (
        <p className="text-small text-danger">{error}</p>
      ) : papers.length === 0 ? (
        <div className="rounded-lg border border-line-soft bg-paper p-6 text-center">
          <FileText className="mx-auto mb-2 h-6 w-6 text-ink-disabled" strokeWidth={1.8} />
          <p className="text-small text-ink-tertiary">还没有试卷。上传试卷资料后会自动识别并导入。</p>
        </div>
      ) : (
        <div className="divide-y divide-line-light rounded-lg border border-line-soft bg-paper">
          {papers.map((paper) => (
            <Link
              key={paper.document_id}
              to={`/exam-papers/${encodeURIComponent(paper.document_id)}`}
              className="flex items-center gap-3 px-4 py-3 hover:bg-paper-2"
            >
              <FileText className="h-4 w-4 text-sea" strokeWidth={2} />
              <div className="min-w-0 flex-1">
                <p className="truncate text-body text-ink">{paper.title}</p>
                <p className="truncate text-caption text-ink-tertiary">
                  {paper.document_name || paper.document_id}
                </p>
              </div>
              {paper.subject ? <Badge variant="neutral" size="sm">{paper.subject}</Badge> : null}
              <Badge variant={paper.status === "ready" ? "success" : "neutral"} size="sm">
                {paper.status === "ready" ? "已导入" : paper.status}
              </Badge>
            </Link>
          ))}
        </div>
      )}
    </AppShell>
  )
}

/** 原生试卷页（主程序）：只读展示卷面；作答/交卷后续复用 quiz session。 */
export function ExamPaperDetailPage({ documentId }: { documentId: string }) {
  const [paper, setPaper] = useState<import("./examPaperApi").ExamPaperDetail | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    examPaperApi
      .get(documentId)
      .then((res) => {
        if (!cancelled) setPaper(res)
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : "打开试卷失败")
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [documentId])

  return (
    <AppShell maxWidth={900}>
      <Link
        to="/exam-papers"
        className="mb-2 inline-flex items-center gap-1 text-caption text-ink-soft hover:text-sea"
      >
        <ArrowLeft className="h-3.5 w-3.5" strokeWidth={2} />
        返回试卷列表
      </Link>
      {loading ? (
        <div className="flex items-center gap-2 text-small text-ink-tertiary">
          <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2} />
          加载中…
        </div>
      ) : error ? (
        <p className="text-small text-danger">{error}</p>
      ) : !paper ? null : (
        <>
          <PageHeader
            title={paper.title}
            subtitle={`${paper.sections.length} 个部分 · ${paper.question_count} 道题`}
          />
          <article className="space-y-6 rounded-lg border border-line-soft bg-paper px-5 py-5">
            {paper.sections.map((section) => (
              <section key={`${section.part_index}-${section.title}`} className="space-y-3">
                <h3 className="font-display text-card-title text-ink">
                  {section.title || `Part ${section.part_index + 1}`}
                </h3>
                {section.material?.content ? (
                  <div className="whitespace-pre-wrap rounded-md bg-paper-2/60 p-3 text-small leading-7 text-ink">
                    {section.material.content}
                  </div>
                ) : null}
                {section.listening_ref ? (
                  <audio controls preload="none" className="w-full" src={section.listening_ref} />
                ) : null}
                {section.questions.map((q) => (
                  <div key={q.id} className="space-y-2 border-t border-line-light pt-3">
                    <p className="whitespace-pre-wrap text-body text-ink">
                      {q.sub_index ? `${q.sub_index}. ` : ""}
                      {q.stem}
                    </p>
                    {q.options?.length ? (
                      <ul className="space-y-1">
                        {q.options.map((option) => (
                          <li key={option.key} className="text-small text-ink-soft">
                            {option.key}. {option.text}
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </div>
                ))}
              </section>
            ))}
          </article>
        </>
      )}
    </AppShell>
  )
}
