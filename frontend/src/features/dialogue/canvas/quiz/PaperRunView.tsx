import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { ArrowLeft, CheckCircle2, ChevronLeft, ChevronRight, Clock, FileText, ImagePlus, Loader2 } from "lucide-react"

import { Button } from "@/components/ui/button"
import { examPaperApi, type ExamPaperDetail, type ExamPaperSection } from "@/features/exam-papers/examPaperApi"
import { cn } from "@/lib/utils"
import { formatPaperText } from "@/features/exam-papers/paperText"
import { uploadsApi } from "@/lib/api"
import type { ReadingContext } from "../types"
import { EnglishText } from "@/components/blocks/EnglishText"

type SubmitResult = {
  total: number
  correct: number
  wrong: number
  unknown: number
  unanswered: number
  score: number
}

function formatClock(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds))
  const m = Math.floor(s / 60)
  const sec = s % 60
  return `${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`
}

/**
 * 试卷模式作答。
 *
 * - 侧边栏模式：一列，材料 + 题目跟着卷面顺序滚动。
 * - 无 Tina / 全屏模式：左栏材料，右栏题目各自独立滚动。
 *
 * 整张卷子一次铺开，不在题目之间跳来跳去；计时结束自动交卷。
 */
function parseInlineOptions(stem: string): {
  stem: string
  options: { key: string; text: string }[]
} {
  const raw = String(stem || "")
  const matches = [...raw.matchAll(/\[([A-D])\]\s*([^\[]*)/g)]
  if (matches.length < 2) return { stem: raw, options: [] }
  const first = matches[0].index ?? 0
  return {
    stem: raw.slice(0, first).trim(),
    options: matches.map((match) => ({ key: match[1], text: String(match[2] || "").trim() })),
  }
}


function parseClozeMaterial(section: ExamPaperSection): { article: string; bank: { key: string; word: string }[] } {
  const content = String(section.material?.content || "")
  const bankIndex = content.search(/\n\s*Word Bank\s*:/i)
  const rawArticle = bankIndex >= 0 ? content.slice(0, bankIndex) : content
  const bankText = bankIndex >= 0 ? content.slice(bankIndex) : ""
  const bank = [...bankText.matchAll(/^([A-O])[.．、]\s*(.+)$/gm)].map((match) => ({
    key: match[1],
    word: String(match[2] || "").trim(),
  }))
  // 不同模型会输出 __26__、_(26) _______、(26) _______、裸数字 26 几种空格格式，
  // 统一归一成 __26__ 后再按题号渲染。
  let article = rawArticle
    .replace(/_{1,2}\s*\((\d{1,3})\)\s*_{2,}/g, (_match, number) => `__${number}__`)
    .replace(/_{1,2}(\d{1,3})_{1,2}/g, (_match, number) => `__${number}__`)
    .replace(/\((\d{1,3})\)\s*_{2,}/g, (_match, number) => `__${number}__`)
  if (!/__\d+__/.test(article)) {
    const legacyNumbers = [...new Set((article.match(/(?<![\w])(\d{1,3})(?![\w])/g) || []).map(Number))]
      .filter((number) => number >= 1 && number <= 99)
    for (const number of legacyNumbers) {
      article = article.replace(new RegExp(`(?<![\w])${number}(?![\w])`, "g"), `__${number}__`)
    }
  }
  return { article, bank }
}

type SavedPaperRun = {
  answers: Record<string, string>
  pageIndex: number
  answerImages: Record<string, string[]>
}

function readPaperRunState(documentId: string): SavedPaperRun {
  try {
    const raw = sessionStorage.getItem(`zhishi.canvas.paper.${documentId}`)
    if (!raw) return { answers: {}, pageIndex: 0, answerImages: {} }
    const parsed = JSON.parse(raw) as Partial<SavedPaperRun>
    return {
      answers: parsed.answers && typeof parsed.answers === "object" ? parsed.answers : {},
      pageIndex: typeof parsed.pageIndex === "number" ? parsed.pageIndex : 0,
      answerImages:
        parsed.answerImages && typeof parsed.answerImages === "object" ? parsed.answerImages : {},
    }
  } catch {
    return { answers: {}, pageIndex: 0, answerImages: {} }
  }
}

export function PaperRunView({
  documentId,
  timeLimitMin,
  withTina,
  onExit,
  onContextChange,
}: {
  documentId: string
  timeLimitMin: number
  withTina: boolean
  onExit: () => void
  onContextChange?: (context: ReadingContext | null) => void
}) {
  const [savedPaperRun] = useState(() => readPaperRunState(documentId))
  const [paper, setPaper] = useState<ExamPaperDetail | null>(null)
  const [answers, setAnswers] = useState<Record<string, string>>(savedPaperRun.answers)
  const [result, setResult] = useState<SubmitResult | null>(null)
  const [loading, setLoading] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pageIndex, setPageIndex] = useState(savedPaperRun.pageIndex)
  const [answerImages, setAnswerImages] = useState<Record<string, string[]>>(savedPaperRun.answerImages)
  const [uploadingImage, setUploadingImage] = useState(false)
  const [activeBlank, setActiveBlank] = useState<string>("")
  const [sectionResults, setSectionResults] = useState<Record<number, {
    total: number
    correct: number
    wrong: number
    unknown: number
    unanswered: number
    score: number
    title: string
    details: { question_id: string; number: number; status: string; user_answer: string; expected_answer: string }[]
  }>>({})
  const [gradingSection, setGradingSection] = useState(false)
  const pageScrollRef = useRef<HTMLDivElement | null>(null)
  const [dictionaryEnabled, setDictionaryEnabled] = useState(() => {
    try {
      return localStorage.getItem("zhishi.exam.dictionary") !== "0"
    } catch {
      return true
    }
  })
  const [remaining, setRemaining] = useState(timeLimitMin > 0 ? timeLimitMin * 60 : 0)
  const submittedRef = useRef(false)
  const leftScrollRef = useRef<HTMLDivElement | null>(null)
  const rightScrollRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    examPaperApi
      .get(documentId)
      .then((value) => {
        if (!cancelled) setPaper(value)
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : "试卷加载失败")
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [documentId])

  useEffect(() => {
    if (submittedRef.current) return
    try {
      sessionStorage.setItem(
        `zhishi.canvas.paper.${documentId}`,
        JSON.stringify({ answers, pageIndex, answerImages }),
      )
    } catch {
      /* ignore */
    }
  }, [answerImages, answers, documentId, pageIndex])

  const submit = useCallback(async (auto = false) => {
    if (submitting || submittedRef.current) return
    submittedRef.current = true
    setSubmitting(true)
    setError(null)
    try {
      const res = await examPaperApi.submit(documentId, answers)
      setResult(res)
      if (auto) setRemaining(0)
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "交卷失败")
      submittedRef.current = false
    } finally {
      setSubmitting(false)
    }
  }, [answers, documentId, submitting])

  useEffect(() => {
    if (timeLimitMin <= 0 || result) return
    const timer = window.setInterval(() => {
      setRemaining((value) => {
        if (value <= 1) {
          window.clearInterval(timer)
          void submit(true)
          return 0
        }
        return value - 1
      })
    }, 1000)
    return () => window.clearInterval(timer)
  }, [result, submit, timeLimitMin])

  useEffect(() => {
    leftScrollRef.current?.scrollTo({ top: 0 })
    rightScrollRef.current?.scrollTo({ top: 0 })
  }, [paper])

  const sections = useMemo(() => paper?.sections ?? [], [paper])
  const totalQuestions = useMemo(
    () => sections.reduce((sum, section) => sum + section.questions.length, 0),
    [sections],
  )
  const answered = Object.values(answers).filter((value) => String(value).trim()).length
  const isEnglish = String(paper?.subject || "").toLowerCase() === "english"
  const englishPages = useMemo(() => {
    if (!isEnglish) return []
    const pages: { kind: "cover" | "section"; section: ExamPaperSection }[] = []
    sections.forEach((section, index) => {
      // 第一页只放 Part I 标题；之后每个材料/作答直接独立成页。
      if (index === 0) pages.push({ kind: "cover", section })
      pages.push({ kind: "section", section })
    })
    return pages
  }, [isEnglish, sections])
  const splitLayout = !withTina

  const setAnswer = (questionId: string, value: string) => {
    setAnswers((prev) => ({ ...prev, [questionId]: value }))
  }

  const uploadAnswerImage = async (questionId: string, file: File) => {
    setUploadingImage(true)
    try {
      const uploaded = await uploadsApi.uploadImage(file)
      setAnswerImages((prev) => ({
        ...prev,
        [questionId]: [...(prev[questionId] || []), uploaded.url],
      }))
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "图片上传失败")
    } finally {
      setUploadingImage(false)
    }
  }

  const renderQuestion = (question: ExamPaperSection["questions"][number]) => {
    const inline = parseInlineOptions(question.stem)
    const options = question.options?.length ? question.options : inline.options
    const stem = question.options?.length ? question.stem : inline.stem
    return (
    <div key={question.id} className="border-t border-line-light pt-3 first:border-t-0 first:pt-0">
      <p className="whitespace-pre-wrap text-body text-ink">
        {question.sub_index ? `${question.sub_index}. ` : ""}
        {/^第\d+题$/.test(String(question.stem || "").trim()) ? "" : formatPaperText(stem)}
      </p>
      {options.length ? (
        <div className="mt-2 grid gap-1.5 sm:grid-cols-2">
          {options.map((option) => {
            const checked = answers[question.id] === option.key
            return (
              <label
                key={option.key}
                className={cn(
                  "flex cursor-pointer items-start gap-2 rounded-lg border px-2.5 py-1.5 text-small",
                  checked
                    ? "border-sea/45 bg-sea-subtle text-ink"
                    : "border-line-soft bg-surface text-ink-secondary hover:border-sea/35",
                )}
              >
                <input
                  type="radio"
                  name={`paper-${question.id}`}
                  checked={checked}
                  onChange={() => setAnswer(question.id, option.key)}
                  className="mt-1"
                />
                <span>{option.key}. {option.text}</span>
              </label>
            )
          })}
        </div>
      ) : (
        <input
          value={answers[question.id] || ""}
          onChange={(event) => setAnswer(question.id, event.target.value)}
          placeholder="输入答案"
          className="mt-2 w-full rounded-md border border-line bg-paper px-2.5 py-1.5 text-small"
        />
      )}
    </div>
    )
  }

  const renderSectionQuestions = (section: ExamPaperSection) => (
    <section
      key={`${section.part_index}-${section.title}`}
      data-question-section={section.part_index}
      className="rounded-xl border border-line-soft bg-paper px-4 py-3.5"
    >
      <h3 className="font-display text-card-title text-ink">
        {section.title || `Section ${section.part_index + 1}`}
      </h3>
      <div className="mt-3 space-y-4">{section.questions.map(renderQuestion)}</div>
    </section>
  )

  const renderSectionMaterial = (section: ExamPaperSection) => {
    if (!section.material?.content) return null
    return (
      <section
        key={`material-${section.part_index}-${section.title}`}
        data-material-section={section.part_index}
        className="rounded-xl border border-line-soft bg-paper px-4 py-3.5"
      >
        <h3 className="font-display text-card-title text-ink">
          {section.title || `Section ${section.part_index + 1}`}
        </h3>
        <div className="mt-2.5 whitespace-pre-wrap text-small leading-7 text-ink">
          {formatPaperText(section.material.content)}
        </div>
      </section>
    )
  }

  const renderSingleColumn = () =>
    sections.map((section) => (
      <section
        key={`${section.part_index}-${section.title}`}
        className="rounded-xl border border-line-soft bg-paper px-4 py-3.5"
      >
        <h3 className="font-display text-card-title text-ink">
          {section.title || `Section ${section.part_index + 1}`}
        </h3>
        {section.material?.content ? (
          <div className="mt-2.5 whitespace-pre-wrap rounded-lg bg-paper-2/60 px-3 py-2.5 text-small leading-7 text-ink">
            {formatPaperText(section.material.content)}
          </div>
        ) : null}
        {section.questions.length > 0 ? (
          <div className="mt-3 space-y-4">{section.questions.map(renderQuestion)}</div>
        ) : null}
      </section>
    ))

  const submitButton = (
    <Button size="md" onClick={() => void submit(false)} disabled={submitting || Boolean(result)}>
      {submitting ? <Loader2 className="h-4 w-4 animate-spin" /> : <FileText className="h-4 w-4" />}
      {result ? "已交卷" : "交卷"}
    </Button>
  )

  useEffect(() => {
    pageScrollRef.current?.scrollTo({ top: 0 })
  }, [pageIndex])

  useEffect(() => {
    if (!onContextChange) return
    const page = englishPages[Math.min(pageIndex, Math.max(0, englishPages.length - 1))]
    if (!isEnglish || !page || !paper) {
      onContextChange(null)
      return
    }
    const section = page.section
    const questionLines = section.questions.map((question, index) => {
      const answer = answers[question.id] || "未作答"
      return `${index + 1}. ${formatPaperText(question.stem)}\n我的答案：${answer}`
    })
    const text = [
      `【英语试卷作答上下文】${paper.title}`,
      `当前第 ${pageIndex + 1} / ${englishPages.length} 页`,
      section.title,
      section.material?.content ? `材料：\n${formatPaperText(section.material.content).slice(0, 6000)}` : "",
      questionLines.length ? `题目：\n${questionLines.join("\n")}` : "",
    ].filter(Boolean).join("\n\n")
    onContextChange({
      docId: documentId,
      docName: paper.title,
      page: pageIndex + 1,
      total: englishPages.length,
      text: text.slice(0, 12000),
    })
    return () => onContextChange(null)
  }, [answers, documentId, englishPages, isEnglish, onContextChange, pageIndex, paper])


  if (loading) {
    return (
      <div className="flex min-h-[220px] items-center justify-center gap-2 text-small text-ink-tertiary">
        <Loader2 className="h-4 w-4 animate-spin text-sea" />
        正在打开试卷…
      </div>
    )
  }

  if (error && !paper) {
    return (
      <div className="rounded-xl border border-danger/25 bg-danger-soft px-4 py-3 text-caption text-danger">
        {error}
      </div>
    )
  }

  const richText = (text: string) =>
    dictionaryEnabled ? <EnglishText text={text} /> : <>{text}</>

  const toggleDictionary = () => {
    setDictionaryEnabled((value) => {
      const next = !value
      try {
        localStorage.setItem("zhishi.exam.dictionary", next ? "1" : "0")
      } catch {
        /* ignore */
      }
      return next
    })
  }

  const gradeCurrentSection = async (section: ExamPaperSection) => {
    if (gradingSection) return
    setGradingSection(true)
    try {
      const result = await examPaperApi.gradeSection(documentId, section.part_index, answers)
      setSectionResults((prev) => ({ ...prev, [section.part_index]: result }))
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "本部分判分失败")
    } finally {
      setGradingSection(false)
    }
  }

  const renderEnglishQuestion = (question: ExamPaperSection["questions"][number], section: ExamPaperSection) => {
    const inline = parseInlineOptions(question.stem)
    const options = question.options?.length ? question.options : inline.options
    const stem = question.options?.length ? question.stem : inline.stem
    const isMatching = !options.length && /section\s*b|matching/i.test(String(section.title || ""))
    const images = answerImages[question.id] || []
    return (
      <div key={question.id} className="border-t border-line-light pt-4 first:border-t-0 first:pt-0">
        <p className="whitespace-pre-wrap text-body leading-7 text-ink">
          {question.sub_index ? `${question.sub_index}. ` : ""}
          {richText(formatPaperText(stem))}
        </p>
        {isMatching ? (
          <div className="mt-2 flex items-center gap-2">
            <span className="text-caption text-ink-tertiary">匹配段落</span>
            <select
              value={answers[question.id] || ""}
              onChange={(event) => setAnswer(question.id, event.target.value)}
              className="rounded-lg border border-line-light bg-surface px-2.5 py-1.5 text-small text-ink outline-none focus:border-sea/50"
            >
              <option value="">选择 A–O</option>
              {"ABCDEFGHIJKLMNO".split("").map((letter) => (
                <option key={letter} value={letter}>{letter}</option>
              ))}
            </select>
          </div>
        ) : options.length ? (
          <div className="mt-2 grid gap-1.5 sm:grid-cols-2">
            {options.map((option) => {
              const checked = answers[question.id] === option.key
              return (
                <label
                  key={option.key}
                  className={cn(
                    "flex cursor-pointer items-start gap-2 rounded-lg border px-2.5 py-1.5 text-small",
                    checked
                      ? "border-sea/45 bg-sea-subtle text-ink"
                      : "border-line-soft bg-surface text-ink-secondary hover:border-sea/35",
                  )}
                >
                  <input
                    type="radio"
                    name={`paper-${question.id}`}
                    checked={checked}
                    onChange={() => setAnswer(question.id, option.key)}
                    className="mt-1"
                  />
                  <span>
                    {option.key}. {richText(option.text)}
                  </span>
                </label>
              )
            })}
          </div>
        ) : (
          <div className="mt-3">
            <textarea
              value={answers[question.id] || ""}
              onChange={(event) => setAnswer(question.id, event.target.value)}
              rows={7}
              placeholder="在这里作答，也可以上传图片；不写也能翻到下一页"
              className="w-full resize-y rounded-xl border border-line-light bg-paper px-3.5 py-3 text-small leading-7 text-ink outline-none focus:border-sea/50 focus:ring-2 focus:ring-sea/10"
            />
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-line-light px-3 py-1.5 text-caption text-ink-soft hover:border-sea/40 hover:text-sea">
                <ImagePlus className="h-3.5 w-3.5" />
                {uploadingImage ? "上传中…" : "上传作答图片"}
                <input
                  type="file"
                  accept="image/*"
                  className="hidden"
                  disabled={uploadingImage}
                  onChange={(event) => {
                    const file = event.target.files?.[0]
                    if (file) void uploadAnswerImage(question.id, file)
                    event.currentTarget.value = ""
                  }}
                />
              </label>
            </div>
            {images.length ? (
              <div className="mt-2 flex flex-wrap gap-2">
                {images.map((src) => (
                  <img key={src} src={src} alt="作答图片" className="h-20 rounded-lg border border-line-light object-cover" />
                ))}
              </div>
            ) : null}
          </div>
        )}
      </div>
    )
  }

  const renderCloze = (section: ExamPaperSection) => {
    const { article, bank } = parseClozeMaterial(section)
    const blankNumbers = [...new Set((article.match(/__(\d+)__/g) || []).map((item) => item.replace(/__/g, "")))]
    const questionForBlank = (number: string, index: number) =>
      section.questions.find((question) => String(question.sub_index) === number) || section.questions[index]
    const selectedForBlank = (number: string, index: number) => {
      const question = questionForBlank(number, index)
      return question ? answers[question.id] || "" : ""
    }
    const parts = article.split(/(__\d+__)/g)
    let blankIndex = -1
    return (
      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_220px]">
        <div className="whitespace-pre-wrap rounded-xl bg-paper-2/40 px-4 py-4 text-small leading-8 text-ink">
          {parts.map((part, index) => {
            const match = part.match(/^__(\d+)__$/)
            if (!match) return <span key={index}>{richText(part)}</span>
            blankIndex += 1
            const number = match[1]
            const letter = selectedForBlank(number, blankIndex)
            const word = bank.find((item) => item.key === letter)?.word
            return (
              <button
                key={index}
                type="button"
                onClick={() => setActiveBlank(number)}
                className={cn(
                  "mx-0.5 inline-flex min-w-[5.5em] items-center justify-center rounded-md border px-1.5 py-0.5 font-mono text-small align-baseline",
                  activeBlank === number
                    ? "border-sea bg-sea-subtle text-sea"
                    : word
                      ? "border-sea/35 bg-sea-subtle/50 text-ink"
                      : "border-line-soft bg-surface text-ink-tertiary",
                )}
              >
                {number}. {word ? richText(word) : "______"}
              </button>
            )
          })}
        </div>
        <aside className="lg:sticky lg:top-2 lg:self-start">
          <div className="rounded-xl border border-line-soft bg-paper px-3 py-3">
            <div className="mb-2 text-caption font-medium text-ink">Word Bank</div>
            <div className="grid grid-cols-2 gap-1.5 lg:grid-cols-1">
              {bank.map((item) => {
                const used = Object.values(answers).includes(item.key)
                return (
                  <button
                    key={item.key}
                    type="button"
                    onClick={() => {
                      if (!activeBlank) return
                      const index = blankNumbers.indexOf(activeBlank)
                      if (index < 0) return
                      const question = questionForBlank(activeBlank, index)
                      if (question) setAnswer(question.id, item.key)
                    }}
                    className={cn(
                      "flex items-center gap-2 rounded-md px-2 py-1.5 text-left text-small transition-colors",
                      used ? "bg-sea-subtle text-sea" : "text-ink-soft hover:bg-paper-2 hover:text-ink",
                    )}
                  >
                    <span className="w-4 shrink-0 font-mono text-caption text-ink-tertiary">{item.key}</span>
                    <span>{richText(item.word)}</span>
                  </button>
                )
              })}
            </div>
            <p className="mt-2 text-[11px] leading-4 text-ink-tertiary">
              先点左边空格，再点右边单词；也可以先跳过，不答不影响翻页。
            </p>
          </div>
        </aside>
      </div>
    )
  }

  const renderEnglishPages = () => {
    const page = englishPages[Math.min(pageIndex, Math.max(0, englishPages.length - 1))]
    if (!page) return null
    const pageTotal = englishPages.length
    const isCover = page.kind === "cover"
    const isCloze =
      String(page.section.kind || "").toLowerCase() === "cloze" ||
      /Word Bank\s*:/i.test(String(page.section.material?.content || ""))
    const isMatching =
      /section\s*b|matching/i.test(String(page.section.title || ""))
    return (
      <div className="flex h-full min-h-0 flex-col">
        <div className="mb-2 flex shrink-0 items-center gap-2">
          <button
            type="button"
            onClick={onExit}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-tertiary transition-colors hover:bg-surface-soft hover:text-ink-primary"
            title="退出试卷作答"
          >
            <ArrowLeft className="h-4 w-4" />
          </button>
          <div className="min-w-0 flex-1">
            <div className="truncate font-display text-[18px] font-semibold leading-tight text-ink-primary">
              {paper?.title || "试卷作答"}
            </div>
            <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-ink-tertiary">
              <span>第 {Math.min(pageIndex + 1, pageTotal)} / {pageTotal} 页</span>
              <span>·</span>
              <span>已答 {answered} / {totalQuestions}</span>
              <span>·</span>
              <span>{sections.length} 个部分</span>
            </div>
          </div>
          {timeLimitMin > 0 ? (
            <div className="shrink-0 rounded-full border border-line-soft bg-surface px-2.5 py-1 text-caption tabular-nums text-ink-secondary">
              <Clock className="mr-1 inline h-3 w-3" />{formatClock(remaining)}
            </div>
          ) : (
            <div className="shrink-0 rounded-full border border-line-soft bg-surface px-2.5 py-1 text-caption text-ink-tertiary">不限时</div>
          )}
          <button
          type="button"
          onClick={toggleDictionary}
          className={cn(
            "shrink-0 rounded-full border px-2.5 py-1 text-caption transition-colors",
            dictionaryEnabled ? "border-sea/35 bg-sea-subtle text-sea" : "border-line-soft bg-surface text-ink-tertiary",
          )}
          title="作答时是否启用英文查词"
        >
          查词{dictionaryEnabled ? "开" : "关"}
        </button>
        <div className="hidden shrink-0 sm:block">{submitButton}</div>
        </div>

        {result ? (
          <div className="mb-3 flex shrink-0 items-center gap-2 rounded-xl border border-success/25 bg-success-soft px-3.5 py-2.5 text-caption text-success">
            <CheckCircle2 className="h-4 w-4 shrink-0" />
            已交卷：{result.correct} / {result.total} 题正确，得分 {result.score}
          </div>
        ) : null}
        {error ? <p className="mb-2 shrink-0 text-caption text-danger">{error}</p> : null}

        <div
          ref={pageScrollRef}
          className={cn(
            "min-h-0 flex-1",
            isMatching ? "flex overflow-hidden" : "scroll-thin overflow-y-auto",
          )}
        >
          {isCover ? (
            <div className="flex min-h-[52vh] items-center justify-start px-8 sm:px-14">
              <h2 className="text-left font-display text-display-m text-ink">{page.section.title}</h2>
            </div>
          ) : (
            <article
              className={cn(
                "rounded-2xl border border-line-soft bg-paper px-5 py-5 sm:px-8 sm:py-7",
                isMatching && "flex min-h-0 w-full flex-1 flex-col",
              )}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="font-display text-card-title text-ink">{page.section.title}</h2>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => void gradeCurrentSection(page.section)}
                  disabled={gradingSection}
                >
                  {gradingSection ? "判分中…" : "本部分判分"}
                </Button>
              </div>
              {sectionResults[page.section.part_index] ? (
                <div className="mt-2 rounded-lg border border-sea/25 bg-sea-subtle/40 px-3 py-2 text-caption text-ink-soft">
                  <p>
                    本部分：{sectionResults[page.section.part_index].correct} / {sectionResults[page.section.part_index].total} 题正确
                    ，得分 {sectionResults[page.section.part_index].score}；不答或少答不会阻止继续翻页。
                  </p>
                  {sectionResults[page.section.part_index].details.some((item) => item.status !== "correct") ? (
                    <div className="mt-1.5 space-y-0.5 text-[11px]">
                      {sectionResults[page.section.part_index].details
                        .filter((item) => item.status !== "correct")
                        .map((item) => (
                          <p key={item.question_id} className={item.status === "wrong" ? "text-danger" : "text-warning"}>
                            第 {item.number} 题：
                            {item.status === "unanswered"
                              ? "未作答"
                              : item.status === "unknown"
                                ? "没有标准答案，暂不能判"
                                : `你的答案 ${item.user_answer || "—"}，正确答案 ${item.expected_answer || "—"}`}
                          </p>
                        ))}
                    </div>
                  ) : null}
                </div>
              ) : null}
              {!isCloze && !isMatching && page.section.material?.content ? (
                <div className="mt-3 whitespace-pre-wrap rounded-xl bg-paper-2/55 px-4 py-3 text-small leading-7 text-ink">
                  {richText(formatPaperText(page.section.material.content))}
                </div>
              ) : null}
              {isCloze ? (
                <div className="mt-5">{renderCloze(page.section)}</div>
              ) : isMatching ? (
                <div className="mt-4 grid min-h-0 flex-1 items-stretch gap-4 lg:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)]">
                  <div key={`matching-material-${page.section.part_index}`} className="h-full overflow-y-auto whitespace-pre-wrap rounded-xl bg-paper-2/45 px-4 py-3 text-small leading-7 text-ink">
                    {page.section.material?.content
                      ? richText(
                          formatPaperText(page.section.material.content)
                            .replace(/\n(?=[A-O]\.\s)/g, "\n\n")
                            .replace(/(?<=[.!?])\s+(?=[A-O]\.\s)/g, "\n\n"),
                        )
                      : null}
                  </div>
                  <div key={`matching-questions-${page.section.part_index}`} className="h-full space-y-2 overflow-y-auto pr-1">
                    <p className="rounded-lg bg-paper-2/60 px-3 py-2 text-caption leading-5 text-ink-tertiary">
                      段落匹配题：为每句话选择最对应的段落字母（A–O），不要求全部做完才能翻页。
                    </p>
                    {page.section.questions.map((question) => renderEnglishQuestion(question, page.section))}
                  </div>
                </div>
              ) : (
                <div className="mt-5 space-y-5">
                  {page.section.questions.length ? (
                    page.section.questions.map((question) => renderEnglishQuestion(question, page.section))
                  ) : (
                    <p className="rounded-xl border border-warning/25 bg-warning-soft px-3.5 py-3 text-caption text-warning">
                      这一部分还没有抽取出题目，请回到试卷详情重新抽取。
                    </p>
                  )}
                </div>
              )}
            </article>
          )}
        </div>

        <div className="mt-3 flex shrink-0 items-center justify-between gap-2 pb-2">
          <Button
            variant="secondary"
            size="sm"
            onClick={() => setPageIndex((value) => Math.max(0, value - 1))}
            disabled={pageIndex <= 0}
          >
            <ChevronLeft className="h-4 w-4" />上一页
          </Button>
          <div className="flex items-center gap-2">
            <Button variant="ghost" size="sm" onClick={onExit}>退出</Button>
            {pageIndex >= pageTotal - 1 ? submitButton : null}
          </div>
          <Button
            variant="primary"
            size="sm"
            onClick={() => setPageIndex((value) => Math.min(pageTotal - 1, value + 1))}
            disabled={pageIndex >= pageTotal - 1}
          >
            下一页<ChevronRight className="h-4 w-4" />
          </Button>
        </div>
      </div>
    )
  }

  if (isEnglish) return renderEnglishPages()

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="mb-3 flex shrink-0 items-start gap-2">
        <button
          type="button"
          onClick={onExit}
          className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-tertiary transition-colors hover:bg-surface-soft hover:text-ink-primary"
          title="退出试卷作答"
        >
          <ArrowLeft className="h-4 w-4" />
        </button>
        <div className="min-w-0 flex-1">
          <div className="font-display text-display-m text-ink-primary">{paper?.title || "试卷作答"}</div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-caption text-ink-tertiary">
            <span>{sections.length} 个部分 · {totalQuestions} 道题</span>
            <span>·</span>
            <span>已答 {answered} / {totalQuestions}</span>
            <span>·</span>
            <span>{withTina ? "Tina 可辅导" : "专注作答（无 Tina）"}</span>
          </div>
        </div>
        {timeLimitMin > 0 ? (
          <div className="shrink-0 rounded-full border border-line-soft bg-surface px-2.5 py-1 text-caption tabular-nums text-ink-secondary">
            <Clock className="mr-1 inline h-3 w-3" />
            {formatClock(remaining)}
          </div>
        ) : (
          <div className="shrink-0 rounded-full border border-line-soft bg-surface px-2.5 py-1 text-caption text-ink-tertiary">
            不限时
          </div>
        )}
        <div className="hidden shrink-0 sm:block">{submitButton}</div>
      </div>

      {result ? (
        <div className="mb-3 flex shrink-0 items-center gap-2 rounded-xl border border-success/25 bg-success-soft px-3.5 py-2.5 text-caption text-success">
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          已交卷：{result.correct} / {result.total} 题正确，得分 {result.score}
          {result.unanswered ? `，未答 ${result.unanswered} 题` : ""}
        </div>
      ) : null}

      {error ? <p className="mb-2 shrink-0 text-caption text-danger">{error}</p> : null}

      {splitLayout ? (
        <div className="flex min-h-0 flex-1 gap-4">
          <div ref={leftScrollRef} className="scroll-thin min-h-0 w-1/2 overflow-y-auto pr-1">
            <div className="space-y-4">{sections.map(renderSectionMaterial)}</div>
          </div>
          <div
            ref={rightScrollRef}
            onScroll={() => {
              const right = rightScrollRef.current
              const left = leftScrollRef.current
              if (!right || !left) return
              const nodes = [...right.querySelectorAll<HTMLElement>("[data-question-section]")]
              let active = 0
              for (const node of nodes) {
                if (node.offsetTop - right.offsetTop <= right.scrollTop + 16) active = Number(node.dataset.questionSection || 0)
              }
              const target = left.querySelector<HTMLElement>(`[data-material-section="${active}"]`)
              if (target) left.scrollTo({ top: target.offsetTop - left.offsetTop })
            }}
            className="scroll-thin min-h-0 w-1/2 overflow-y-auto pl-1"
          >
            <div className="space-y-4">{sections.map(renderSectionQuestions)}</div>
            <div className="mt-4 flex justify-end gap-2 pb-2">
              <Button variant="secondary" size="sm" onClick={onExit}>退出</Button>
              {submitButton}
            </div>
          </div>
        </div>
      ) : (
        <div className="scroll-thin min-h-0 flex-1 overflow-y-auto">
          <div className="space-y-5">{renderSingleColumn()}</div>
          <div className="mt-4 flex justify-end gap-2 pb-2">
            <Button variant="secondary" size="sm" onClick={onExit}>退出</Button>
            {submitButton}
          </div>
        </div>
      )}
    </div>
  )
}
