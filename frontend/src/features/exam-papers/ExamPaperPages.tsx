import { useCallback, useEffect, useRef, useState } from "react"
import { Link } from "react-router-dom"
import { ArrowLeft, FileText, Loader2, Upload, X } from "lucide-react"
import { AppShell } from "@/components/layout/AppShell"
import { PageHeader } from "@/components/blocks/PageHeader"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { request } from "@/lib/api"
import { examPaperApi, type ExamPaperSummary } from "./examPaperApi"

type ListeningUnit = {
  paper_id: string
  section_id: string
  media_url: string
  title?: string | null
  transcript?: string | null
}

type SubmitResult = {
  total: number
  correct: number
  wrong: number
  unknown: number
  unanswered: number
  score: number
}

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

/** 原生试卷页（主程序）：卷面 + 作答 + 交卷；听力由英语插件绑定。 */
export function ExamPaperDetailPage({ documentId }: { documentId: string }) {
  const [paper, setPaper] = useState<import("./examPaperApi").ExamPaperDetail | null>(null)
  const [listening, setListening] = useState<Record<string, ListeningUnit>>({})
  const [answers, setAnswers] = useState<Record<string, string>>({})
  const [result, setResult] = useState<SubmitResult | null>(null)
  const [loading, setLoading] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [uploading, setUploading] = useState<string | null>(null)
  const [listeningDialog, setListeningDialog] = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const uploadSectionRef = useRef<string | null>(null)

  const loadListening = useCallback(async () => {
    try {
      const res = await request<{ units: ListeningUnit[] }>(
        "GET",
        `/api/v1/plugins/english/listening?paper_id=${encodeURIComponent(documentId)}`,
      )
      const map: Record<string, ListeningUnit> = {}
      for (const unit of res.units ?? []) map[unit.section_id] = unit
      setListening(map)
      return map
    } catch {
      setListening({})
      return {}
    }
  }, [documentId])

  useEffect(() => {
    let cancelled = false
    examPaperApi
      .get(documentId)
      .then((res) => {
        if (cancelled) return
        setPaper(res)
        void loadListening().then((units) => {
          if (cancelled) return
          const englishListening = (res.sections || []).find(
            (section) => section.kind === "listening" && !units[String(section.part_index)],
          )
          const skipped = sessionStorage.getItem(`exam-listening-skip:${documentId}`)
          if (res.subject === "english" && englishListening && !skipped) {
            setListeningDialog(String(englishListening.part_index))
          }
        })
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
  }, [documentId, loadListening])

  const uploadListening = async (sectionId: string, file: File) => {
    setUploading(sectionId)
    try {
      const form = new FormData()
      form.append("file", file)
      const media = await request<{ url: string }>("POST", "/api/v1/media/audio", form, true)
      await request("POST", "/api/v1/plugins/english/listening/bind", {
        paper_id: documentId,
        section_id: sectionId,
        media_url: media.url,
        title: file.name,
      })
      await loadListening()
      setListeningDialog(null)
    } finally {
      setUploading(null)
      uploadSectionRef.current = null
      if (inputRef.current) inputRef.current.value = ""
    }
  }

  const submit = async () => {
    setSubmitting(true)
    setError(null)
    try {
      const res = await request<SubmitResult>(
        "POST",
        `/api/v1/exam-papers/${encodeURIComponent(documentId)}/submit`,
        { answers },
      )
      setResult(res)
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "交卷失败")
    } finally {
      setSubmitting(false)
    }
  }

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
          <input
            ref={inputRef}
            type="file"
            accept="audio/*,.mp3,.m4a,.aac,.wav,.ogg"
            className="hidden"
            onChange={(event) => {
              const file = event.target.files?.[0]
              const sectionId = uploadSectionRef.current
              if (file && sectionId) void uploadListening(sectionId, file)
            }}
          />
          {result ? (
            <div className="mb-3 rounded-lg border border-sea/30 bg-sea/5 px-4 py-3 text-small text-ink">
              已交卷：{result.correct} / {result.total} 题正确，得分 {result.score}。
              {result.unanswered ? ` 未答 ${result.unanswered} 题。` : ""}
            </div>
          ) : null}
          <article className="space-y-6 rounded-lg border border-line-soft bg-paper px-5 py-5">
            {paper.sections.map((section) => {
              const sectionId = String(section.part_index)
              const unit = listening[sectionId]
              const audioUrl = unit?.media_url || section.listening_ref
              return (
                <section key={`${section.part_index}-${section.title}`} className="space-y-3">
                  <h3 className="font-display text-card-title text-ink">
                    {section.title || `Part ${section.part_index + 1}`}
                  </h3>
                  {section.kind === "listening" ? (
                    audioUrl ? (
                      <audio controls preload="none" className="w-full" src={audioUrl} />
                    ) : (
                      <button
                        type="button"
                        className="inline-flex items-center gap-1 rounded-md border border-line px-2.5 py-1.5 text-caption text-ink-soft hover:bg-paper-2"
                        onClick={() => {
                          uploadSectionRef.current = sectionId
                          inputRef.current?.click()
                        }}
                        disabled={uploading === sectionId}
                      >
                        {uploading === sectionId ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2} />
                        ) : (
                          <Upload className="h-3.5 w-3.5" strokeWidth={2} />
                        )}
                        上传听力
                      </button>
                    )
                  ) : null}
                  {section.material?.content ? (
                    <div className="whitespace-pre-wrap rounded-md bg-paper-2/60 p-3 text-small leading-7 text-ink">
                      {section.material.content}
                    </div>
                  ) : null}
                  {section.questions.map((q) => (
                    <div key={q.id} className="space-y-2 border-t border-line-light pt-3">
                      <p className="whitespace-pre-wrap text-body text-ink">
                        {q.sub_index ? `${q.sub_index}. ` : ""}
                        {q.stem}
                      </p>
                      {q.options?.length ? (
                        <div className="space-y-1">
                          {q.options.map((option) => (
                            <label
                              key={option.key}
                              className="flex cursor-pointer items-start gap-2 text-small text-ink-soft"
                            >
                              <input
                                type="radio"
                                name={`q-${q.id}`}
                                checked={answers[q.id] === option.key}
                                onChange={() =>
                                  setAnswers((prev) => ({ ...prev, [q.id]: option.key }))
                                }
                                className="mt-1"
                              />
                              <span>
                                {option.key}. {option.text}
                              </span>
                            </label>
                          ))}
                        </div>
                      ) : (
                        <input
                          value={answers[q.id] || ""}
                          onChange={(event) =>
                            setAnswers((prev) => ({ ...prev, [q.id]: event.target.value }))
                          }
                          placeholder="输入答案"
                          className="w-full rounded-md border border-line bg-paper px-2.5 py-1.5 text-small"
                        />
                      )}
                    </div>
                  ))}
                </section>
              )
            })}
          </article>
          <div className="mt-3 flex justify-end">
            <Button onClick={() => void submit()} disabled={submitting || Boolean(result)}>
              {submitting ? "判分中…" : result ? "已交卷" : "交卷"}
            </Button>
          </div>

          {listeningDialog ? (
            <div className="fixed inset-0 z-50 flex items-center justify-center bg-ink/30 px-4">
              <div className="w-full max-w-md rounded-xl border border-line-soft bg-paper p-5 shadow-lg">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <h3 className="text-card-title font-semibold text-ink">上传英语听力</h3>
                    <p className="mt-1 text-caption text-ink-tertiary">
                      这份卷子被识别为英语试卷。可以现在上传听力音频，也可以稍后在试卷里补传。
                    </p>
                  </div>
                  <button
                    type="button"
                    className="rounded p-1 text-ink-tertiary hover:bg-paper-2"
                    onClick={() => {
                      sessionStorage.setItem(`exam-listening-skip:${documentId}`, "1")
                      setListeningDialog(null)
                    }}
                    aria-label="关闭"
                  >
                    <X className="h-4 w-4" strokeWidth={2} />
                  </button>
                </div>
                <div className="mt-4 flex items-center gap-2">
                  <Button
                    onClick={() => {
                      uploadSectionRef.current = listeningDialog
                      inputRef.current?.click()
                    }}
                    disabled={uploading === listeningDialog}
                  >
                    {uploading === listeningDialog ? "上传中…" : "选择音频文件"}
                  </Button>
                  <Button
                    variant="ghost"
                    onClick={() => {
                      sessionStorage.setItem(`exam-listening-skip:${documentId}`, "1")
                      setListeningDialog(null)
                    }}
                  >
                    稍后再说
                  </Button>
                </div>
              </div>
            </div>
          ) : null}
        </>
      )}
    </AppShell>
  )
}
