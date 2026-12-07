import {
  Component,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ErrorInfo,
  type ReactNode,
} from "react"
import {
  AlertTriangle,
  BookOpen,
  Check,
  ChevronRight,
  ExternalLink,
  FileText,
  Loader2,
  Pause,
  PlayCircle,
  Target,
  Volume2,
} from "lucide-react"
import {
  Bar,
  BarChart,
  CartesianGrid,
  Line,
  LineChart,
  Scatter,
  ScatterChart,
  XAxis,
  YAxis,
} from "recharts"
import { cn } from "@/lib/utils"
import { canSpeak, speakText, stopSpeaking } from "@/lib/speech"
import { lookupDict, rememberDict, type EnglishDictEntry } from "@/lib/englishDict"
import { EnglishText } from "@/components/blocks/EnglishText"
import { MarkdownWithMath } from "@/components/blocks/MarkdownWithMath"
import { Player } from "@/components/player/Player"
import { normalizePlayerExtension, textSegments } from "@/components/player/types"
import { ChartContainer, ChartTooltip, ChartTooltipContent, type ChartConfig } from "@/components/ui/chart"
import { getApiBase, quizApi } from "@/lib/api"
import type {
  EntityAudio,
  EntityCard,
  EntityChart,
  EntityChartSeries,
  EntityExtensionData,
  EntityExtensions,
  EntityLink,
  EntityPaper,
  EntityPaperAudio,
  EntityPaperPage,
  EntityPaperQuestion,
  EntityWord,
  QuestionAnswerRecord,
} from "@/types"

/**
 * 插件扩展槽的通用渲染器。
 *
 * 后端插件（如「英语」）往实体的 `extensions` 里塞数据，前端只按固定键渲染：
 * audio → 发音按钮、words → 词条 chip、dict → 词典卡、paper → 卷子、
 * player → 听力播放器、card → 图文卡、chart → 折线/柱状/散点图、links → 外链胶囊。
 *
 * **插件永远不碰前端代码**，加新领域（物理的受力图、化学的结构式）时只要复用
 * 已有键，或者在这里加一个新键 + 一个渲染器。
 *
 * 插件数据是**外部输入**：一律按「可能是对象、可能是字符串、可能是 null」处理，
 * 渲染崩了也只吞掉这一块（见 ExtensionErrorBoundary），不连累整页。
 */

/** 插件数据是外部输入：不是数组就当空数组，别让 `.map` 把整页打白 */
function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : []
}

/** 离开页面时停掉朗读，别让声音跟着用户走 */
function useStopOnUnmount() {
  useEffect(() => stopSpeaking, [])
}

/** 插件给的地址都是相对路径（后端可能部署在另一台机器），拼上 API base 再播 */
function absoluteUrl(src?: string): string | undefined {
  if (!src) return undefined
  if (/^https?:\/\//i.test(src) || src.startsWith("blob:")) return src
  return `${getApiBase()}${src}`
}

// ---- 发音按钮 ----

/**
 * 发音按钮：`src` 有值就播音频文件，否则用浏览器 TTS 朗读 `text`。
 *
 * 第一版英语插件只给 `text`（零依赖、离线可用）；以后接真人录音或云端 TTS 时，
 * 插件把 `src` 填上，这里自动优先用它。
 */
export const AudioButton = memo(function AudioButton({
  audio,
  label,
  className,
}: {
  audio: EntityAudio
  /** 覆盖显示文字；不传就只显示喇叭图标 */
  label?: string
  className?: string
}) {
  const [playing, setPlaying] = useState(false)
  const [failed, setFailed] = useState(false)
  const audioRef = useRef<HTMLAudioElement>(null)
  useStopOnUnmount()

  const usable = Boolean(audio.src) || Boolean(audio.text && canSpeak())

  const toggle = useCallback(() => {
    if (!usable || failed) return
    if (playing) {
      audioRef.current?.pause()
      stopSpeaking()
      setPlaying(false)
      return
    }
    if (audio.src) {
      const el = audioRef.current
      if (!el) return
      el.currentTime = 0
      void el
        .play()
        .then(() => setPlaying(true))
        .catch(() => setFailed(true))
      return
    }
    const ok = speakText(audio.text || "", audio.lang || "en-US", () => setPlaying(false))
    if (ok) setPlaying(true)
    else setFailed(true)
  }, [audio.lang, audio.src, audio.text, failed, playing, usable])

  const text = label ?? audio.label ?? "发音"
  const icon = playing ? (
    <Pause className="w-3.5 h-3.5" strokeWidth={2} />
  ) : (
    <Volume2 className="w-3.5 h-3.5" strokeWidth={2} />
  )

  return (
    <button
      type="button"
      onClick={toggle}
      disabled={!usable || failed}
      title={failed ? "这个设备不支持朗读" : text}
      aria-label={text}
      className={cn(
        "inline-flex items-center gap-1 h-6 px-2 rounded-full border text-caption transition-colors",
        playing
          ? "border-sea/50 bg-sea-subtle text-sea"
          : "border-line-soft bg-paper text-ink-soft hover:border-sea/40 hover:text-sea",
        (!usable || failed) && "opacity-50 cursor-not-allowed",
        className,
      )}
    >
      {icon}
      {label ? <span>{label}</span> : null}
      {audio.src ? (
        <audio
          ref={audioRef}
          src={audio.src}
          onEnded={() => setPlaying(false)}
          onError={() => setFailed(true)}
          preload="none"
        />
      ) : null}
    </button>
  )
})

// ---- 词条 chip ----

/**
 * 生词 chip：**hover 出释义**（触屏点「?」也行），点单词本身发音。
 *
 * 释义只在需要时才查，并且走 `lib/englishDict.ts` 的进程内缓存：
 * 同一页里重复出现的词只请求一次，鼠标扫过不会打出一串请求。
 */
export const WordChip = memo(function WordChip({ word }: { word: EntityWord }) {
  const [pinned, setPinned] = useState(false)
  const [hovered, setHovered] = useState(false)
  const [playing, setPlaying] = useState(false)
  const [loading, setLoading] = useState(false)
  const [fetched, setFetched] = useState<EnglishDictEntry | null>(null)
  useStopOnUnmount()

  const inlineDetail = [word.phonetic, word.meaning].filter(Boolean).join(" ")
  // 插件直接给了释义时，顺手写进缓存，正文里再 hover 同一个词就不用查了
  useEffect(() => {
    if (word.meaning || word.phonetic) {
      rememberDict({ word: word.word, phonetic: word.phonetic, meanings: word.meaning ? [word.meaning] : [] })
    }
  }, [word.meaning, word.phonetic, word.word])

  const ensureDetail = useCallback(() => {
    if (fetched || loading || inlineDetail || !word.dictUrl) return
    const cached = lookupDict(word.word, word.dictUrl)
    setLoading(true)
    void cached.then((data) => {
      setFetched(data)
      setLoading(false)
    })
  }, [fetched, inlineDetail, loading, word.dictUrl, word.word])

  const speakWord = useCallback(() => {
    const audio = word.audio
    if (audio?.src) {
      const el = new Audio(audio.src)
      el.onended = () => setPlaying(false)
      el.onerror = () => setPlaying(false)
      setPlaying(true)
      void el.play().catch(() => setPlaying(false))
      return
    }
    const ok = speakText(word.word, audio?.lang || "en-US", () => setPlaying(false))
    if (ok) setPlaying(true)
  }, [word.audio, word.word])

  const hasDetail = Boolean(inlineDetail) || Boolean(word.dictUrl)
  const open = pinned || hovered
  const meanings = fetched?.meanings ?? []
  const phonetic = inlineDetail || fetched?.phonetic || ""

  return (
    <span
      className="inline-flex flex-wrap items-center gap-0.5 rounded-full border border-line-soft bg-paper"
      onMouseEnter={() => {
        setHovered(true)
        ensureDetail()
      }}
      onMouseLeave={() => setHovered(false)}
    >
      <button
        type="button"
        onClick={speakWord}
        title={`朗读 ${word.word}`}
        className={cn(
          "inline-flex items-center gap-1 h-6 pl-2 pr-1.5 text-caption transition-colors",
          playing ? "text-sea" : "text-ink-soft hover:text-sea",
        )}
      >
        <Volume2 className="w-3 h-3" strokeWidth={2} />
        <span className="font-medium">{word.word}</span>
      </button>
      {hasDetail ? (
        <button
          type="button"
          onClick={() => {
            setPinned((prev) => !prev)
            ensureDetail()
          }}
          title="音标 / 释义"
          className="h-6 px-1.5 text-caption text-ink-tertiary hover:text-ink-soft"
        >
          {loading ? <Loader2 className="w-3 h-3 animate-spin" strokeWidth={2} /> : pinned ? "×" : "?"}
        </button>
      ) : null}
      {open ? (
        <span className="px-1.5 pb-0.5 text-caption text-ink-tertiary">
          {phonetic ? <span className="mr-1">{phonetic}</span> : null}
          {meanings.length ? meanings.join("；") : loading ? "查询中…" : phonetic ? "" : "没查到释义"}
        </span>
      ) : null}
    </span>
  )
})

// ---- 词典卡 ----

const DictCard = memo(function DictCard({
  dict,
}: {
  dict: NonNullable<EntityExtensionData["dict"]>
}) {
  return (
    <div className="w-full rounded-lg border border-line-soft bg-paper-2/60 px-3 py-2">
      <div className="flex items-center gap-2">
        <span className="font-display text-[15px] text-ink">{dict.word}</span>
        {dict.phonetic ? (
          <span className="text-caption text-ink-tertiary">{dict.phonetic}</span>
        ) : null}
      </div>
      {dict.meanings?.length ? (
        <ul className="mt-1 space-y-0.5 text-small text-ink-soft">
          {dict.meanings.map((m, i) => (
            <li key={i}>{m}</li>
          ))}
        </ul>
      ) : null}
      {dict.examples?.length ? (
        <ul className="mt-1 space-y-0.5 text-caption text-ink-tertiary">
          {dict.examples.map((e, i) => (
            <li key={i}>{e}</li>
          ))}
        </ul>
      ) : null}
    </div>
  )
})

// ---- 卷子 ----

type GradeResult = {
  status?: string
  correct_answer?: string | null
  explanation?: string | null
  ai_reason?: string | null
}

const _STATUS_LABEL: Record<string, string> = {
  correct: "对",
  wrong: "错",
  unknown: "不会",
}

/** 卷子里的一道题：可作答（判题走 /api/v1/quiz/grade，不需要刷题会话）、可回看历史 */
const PaperQuestion = memo(function PaperQuestion({
  index,
  question,
  documentId,
}: {
  index: number
  question: EntityPaperQuestion
  documentId?: string
}) {
  const [answer, setAnswer] = useState("")
  const [result, setResult] = useState<GradeResult | null>(null)
  const [history, setHistory] = useState<QuestionAnswerRecord[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const options = question.options ?? []

  const submit = useCallback(async () => {
    if (!answer.trim() || busy) return
    setBusy(true)
    setError(null)
    try {
      const res = (await quizApi.grade({
        question_id: question.id,
        user_answer: answer.trim(),
        document_id: documentId,
      })) as GradeResult
      setResult(res)
    } catch (err) {
      setError(err instanceof Error ? err.message : "判题失败，稍后再试")
    } finally {
      setBusy(false)
    }
  }, [answer, busy, documentId, question.id])

  const review = useCallback(async () => {
    if (history) {
      setHistory(null)
      return
    }
    try {
      const res = await quizApi.questionHistory(question.id)
      setHistory(res.answers ?? [])
    } catch {
      setHistory([])
    }
  }, [history, question.id])

  return (
    <div className="rounded-lg border border-line-soft bg-paper px-3 py-2.5">
      <div className="flex items-start gap-1.5">
        <span className="mt-0.5 shrink-0 text-caption text-ink-tertiary">{index}.</span>
        <div className="min-w-0 flex-1 text-small leading-6 text-ink">
          <EnglishText text={question.stem} />
        </div>
        {question.attempt_count ? (
          <span className="shrink-0 text-caption text-ink-disabled">做过 {question.attempt_count} 次</span>
        ) : null}
      </div>

      {/* 插件扩展槽：题目自己的发音按钮 / 生词 chip（无扩展时返回 null） */}
      <EntityExtensionsView extensions={question.extensions} className="mt-1.5 pl-4" />

      {options.length ? (
        <div className="mt-1.5 space-y-1 pl-4">
          {options.map((opt) => (
            <button
              key={opt.key}
              type="button"
              onClick={() => setAnswer(opt.key)}
              className={cn(
                "flex w-full items-start gap-1.5 rounded-md border px-2 py-1 text-left text-small transition-colors",
                answer === opt.key
                  ? "border-sea/50 bg-sea-subtle text-sea"
                  : "border-transparent text-ink-soft hover:border-line-soft hover:bg-paper-2/60",
              )}
            >
              <span className="font-medium">{opt.key}.</span>
              <span className="min-w-0 flex-1">
                <EnglishText text={opt.text} />
              </span>
            </button>
          ))}
        </div>
      ) : (
        <textarea
          value={answer}
          onChange={(e) => setAnswer(e.target.value)}
          rows={2}
          placeholder="写下你的答案"
          className="mt-1.5 w-full rounded-md border border-line-soft bg-paper px-2 py-1 text-small text-ink outline-none focus:border-sea/50"
        />
      )}

      <div className="mt-2 flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => void submit()}
          disabled={busy || !answer.trim()}
          className={cn(
            "inline-flex h-6 items-center gap-1 rounded-full border px-2.5 text-caption transition-colors",
            busy || !answer.trim()
              ? "cursor-not-allowed border-line-soft text-ink-disabled"
              : "border-sea/40 text-sea hover:bg-sea-subtle",
          )}
        >
          {busy ? <Loader2 className="w-3 h-3 animate-spin" strokeWidth={2} /> : <Check className="w-3 h-3" strokeWidth={2} />}
          判题
        </button>
        <button
          type="button"
          onClick={() => void review()}
          className="inline-flex h-6 items-center gap-1 rounded-full border border-line-soft px-2.5 text-caption text-ink-soft hover:text-sea"
        >
          <ChevronRight className="w-3 h-3" strokeWidth={2} />
          {history ? "收起回看" : "回看"}
        </button>
        {result ? (
          <span
            className={cn(
              "text-caption",
              result.status === "correct" ? "text-sea" : result.status === "wrong" ? "text-danger" : "text-ink-tertiary",
            )}
          >
            {_STATUS_LABEL[result.status || ""] || result.status}
            {result.status !== "correct" && result.correct_answer ? ` · 正确答案 ${result.correct_answer}` : ""}
          </span>
        ) : null}
        {error ? <span className="text-caption text-danger">{error}</span> : null}
      </div>

      {result?.ai_reason || result?.explanation ? (
        <p className="mt-1 text-caption leading-5 text-ink-tertiary">{result.ai_reason || result.explanation}</p>
      ) : null}

      {history ? (
        history.length ? (
          <ul className="mt-1.5 space-y-0.5 border-t border-line-light pt-1.5">
            {history.slice(-3).map((item) => (
              <li key={item.id} className="text-caption text-ink-tertiary">
                {(item.answered_at || "").slice(0, 16).replace("T", " ")} · {_STATUS_LABEL[item.status] || item.status}
                {item.user_answer ? ` · 作答 ${item.user_answer}` : ""}
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-1.5 text-caption text-ink-disabled">还没有作答记录</p>
        )
      ) : null}
    </div>
  )
})

/**
 * 卷子渲染器：卷面（可翻页、单词可 hover）+ 听力音频 + 做题（可作答、可回看）。
 *
 * 数据全由插件产出（`extensions.<plugin>.paper`），这里只负责画。
 */
export const PaperView = memo(function PaperView({ paper }: { paper: EntityPaper }) {
  const [tab, setTab] = useState<"paper" | "questions">("paper")
  const [pageIndex, setPageIndex] = useState(0)

  const pages = asArray<EntityPaperPage>(paper.pages)
  const questions = asArray<EntityPaperQuestion>(paper.questions)
  const audio = asArray<EntityPaperAudio>(paper.audio)
  const stats = paper.stats && typeof paper.stats === "object" ? paper.stats : {}
  const page = pages[Math.min(pageIndex, Math.max(pages.length - 1, 0))]
  // 卷子 payload 目前没有逐句时间：把卷面正文按行当成占位 cue 的文本段，
  // 播放器按音频总时长/文本长度估算时间（UI 会标注「估算」）。
  // 只有一段听力时才这样占位——多段音频对不上卷面段落，宁可不给假时间。
  const cueSegments = useMemo(
    () => textSegments(pages.map((item) => (item as { text?: unknown }).text), 60),
    [pages],
  )

  return (
    <div className="w-full space-y-2.5 rounded-xl border border-line-soft bg-paper-2/40 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <FileText className="w-4 h-4 text-sea" strokeWidth={2} />
        <span className="font-display text-[15px] text-ink">{paper.title}</span>
        <span className="text-caption text-ink-tertiary">
          {stats.page_count ?? pages.length} 页 · {stats.question_count ?? questions.length} 题
          {audio.length ? ` · 听力 ${audio.length} 段` : ""}
        </span>
      </div>

      {audio.length ? (
        <div className="space-y-2">
          {audio.map((item, index) => (
            <Player
              key={item.id || index}
              src={absoluteUrl(item.src)}
              label={item.label || "听力"}
              cues={(item as { cues?: unknown }).cues}
              fallbackSegments={audio.length === 1 ? cueSegments : undefined}
            />
          ))}
        </div>
      ) : null}

      <div className="flex items-center gap-1">
        {(
          [
            ["paper", "卷面"],
            ["questions", `做题 ${stats.answered_count ?? 0}/${stats.question_count ?? questions.length}`],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            onClick={() => setTab(key)}
            className={cn(
              "h-6 rounded-full border px-2.5 text-caption transition-colors",
              tab === key
                ? "border-sea/50 bg-sea-subtle text-sea"
                : "border-line-soft text-ink-soft hover:text-sea",
            )}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === "paper" ? (
        <div className="space-y-2">
          {pages.length > 1 ? (
            <div className="flex flex-wrap gap-1">
              {pages.map((item, i) => (
                <button
                  key={item.number}
                  type="button"
                  onClick={() => setPageIndex(i)}
                  className={cn(
                    "h-6 min-w-6 rounded border px-1.5 text-caption",
                    i === pageIndex
                      ? "border-sea/50 bg-sea-subtle text-sea"
                      : "border-line-soft text-ink-soft hover:text-sea",
                  )}
                >
                  {item.number}
                </button>
              ))}
            </div>
          ) : null}
          {page ? (
            <div className="whitespace-pre-wrap break-words rounded-lg border border-line-light bg-paper px-3 py-2.5 text-small leading-7 text-ink-soft">
              <EnglishText text={page.text} />
            </div>
          ) : (
            <p className="text-small text-ink-tertiary">这份卷子还没有解析出卷面，等资料解析完成再回来。</p>
          )}
          {paper.truncated ? (
            <p className="text-caption text-ink-disabled">卷面太长，只显示了一部分；完整内容请到资料页看原文。</p>
          ) : null}
        </div>
      ) : questions.length ? (
        <div className="space-y-2">
          {questions.map((question, i) => (
            <PaperQuestion
              key={question.id}
              index={i + 1}
              question={question}
              documentId={paper.document_id}
            />
          ))}
        </div>
      ) : (
        <p className="text-small text-ink-tertiary">这份卷子还没有题目，先在出题页给它出题。</p>
      )}
    </div>
  )
})

// ---- 图文卡 ----

/** 插件给的地址是外部输入：只放行 http(s) / 站内相对路径，别让 javascript: 混进来 */
function isSafeUrl(url?: string): url is string {
  return Boolean(url && /^(https?:\/\/|\/)/i.test(url))
}

function openExternal(url?: string) {
  if (!isSafeUrl(url)) return
  window.open(url, "_blank", "noopener,noreferrer")
}

/**
 * 图文卡：标题 + 配图 + Markdown 正文 + 底部按钮。
 *
 * 图是图床相对路径，正文走 MarkdownWithMath（支持 $公式$），
 * 按钮一律新开标签页，不把用户从当前题目上带走。
 */
const CardView = memo(function CardView({ card }: { card: EntityCard }) {
  const [imageFailed, setImageFailed] = useState(false)
  const actions = asArray<NonNullable<EntityCard["actions"]>[number]>(card.actions).filter(
    (action) => action && typeof action === "object" && isSafeUrl(action.url),
  )
  const image = isSafeUrl(card.image) ? absoluteUrl(card.image) : undefined

  return (
    <div className="w-full space-y-2 rounded-xl border border-line-soft bg-paper-2/40 p-3">
      {card.title ? (
        <div className="flex items-center gap-2">
          <FileText className="w-4 h-4 shrink-0 text-sea" strokeWidth={2} />
          <span className="font-display text-[15px] text-ink">{card.title}</span>
        </div>
      ) : null}
      {image && !imageFailed ? (
        <img
          src={image}
          alt={card.title || "插件配图"}
          loading="lazy"
          onError={() => setImageFailed(true)}
          className="max-h-64 w-full rounded-lg border border-line-light bg-paper object-contain"
        />
      ) : null}
      {card.body ? <MarkdownWithMath className="text-small text-ink-soft">{card.body}</MarkdownWithMath> : null}
      {actions.length ? (
        <div className="flex flex-wrap gap-2">
          {actions.map((action, i) => (
            <button
              key={`${action.url}-${i}`}
              type="button"
              onClick={() => openExternal(action.url)}
              className="inline-flex h-6 items-center gap-1 rounded-full border border-line-soft bg-paper px-2.5 text-caption text-ink-soft transition-colors hover:border-sea/40 hover:text-sea"
            >
              <span className="max-w-[14rem] truncate">{action.label || action.url}</span>
              <ExternalLink className="w-3 h-3" strokeWidth={2} />
            </button>
          ))}
        </div>
      ) : null}
    </div>
  )
})

// ---- 图表 ----

const CHART_COLORS = ["var(--sea)", "var(--ember)", "var(--success)", "var(--info)", "var(--sea-bright)"]

const CHART_KIND_LABEL: Record<EntityChart["kind"], string> = {
  line: "折线图",
  bar: "柱状图",
  scatter: "散点图",
}

/** 单条序列里的合法点（插件可能给字符串 / null，一律过一遍 Number） */
function seriesPoints(series?: EntityChartSeries): { x: number; y: number }[] {
  if (!series || typeof series !== "object") return []
  return asArray<{ x: unknown; y: unknown }>(series.points).flatMap((point) => {
    if (!point || typeof point !== "object") return []
    const x = Number(point.x)
    const y = Number(point.y)
    return Number.isFinite(x) && Number.isFinite(y) ? [{ x, y }] : []
  })
}

/** 折线 / 柱状要宽表（同一 x 的所有序列并到一行）；x 升序 */
function mergeSeries(series: EntityChartSeries[]): Record<string, number>[] {
  const rows = new Map<number, Record<string, number>>()
  series.forEach((item, index) => {
    for (const point of seriesPoints(item)) {
      const row = rows.get(point.x) ?? { x: point.x }
      row[`v${index}`] = point.y
      rows.set(point.x, row)
    }
  })
  return [...rows.values()].sort((a, b) => a.x - b.x)
}

/**
 * 图表：line / bar / scatter。
 *
 * 走 `components/ui/chart.tsx` 的 ChartContainer 封装（主题色、tooltip、响应式都现成），
 * 序列按顺序取配色，dataKey 用 `v0 / v1 …`（序列名可以是中文 / 重复，不能当 key）。
 */
const ChartView = memo(function ChartView({ chart }: { chart: EntityChart }) {
  const series = asArray<EntityChartSeries>(chart.series).filter(
    (item) => item && typeof item === "object",
  )
  const kind: EntityChart["kind"] =
    chart.kind === "bar" || chart.kind === "scatter" ? chart.kind : "line"
  const config: ChartConfig = {}
  series.forEach((item, index) => {
    config[`v${index}`] = {
      label: item.name || `序列 ${index + 1}`,
      color: CHART_COLORS[index % CHART_COLORS.length],
    }
  })
  const rows = kind === "scatter" ? [] : mergeSeries(series)
  const hasData = kind === "scatter" ? series.some((item) => seriesPoints(item).length) : rows.length > 0

  if (!hasData) {
    return (
      <p className="text-caption text-ink-disabled">
        {CHART_KIND_LABEL[kind]}没有可用数据（series[].points 需要数字 x / y）
      </p>
    )
  }

  const margin = { top: 8, right: 12, bottom: 4, left: 0 }
  const axisProps = { tickLine: false, axisLine: false, tick: { fontSize: 11 } } as const

  return (
    <div className="w-full space-y-1.5 rounded-xl border border-line-soft bg-paper-2/40 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-caption text-ink-tertiary">{CHART_KIND_LABEL[kind]}</span>
        {series.length > 1 ? (
          <div className="flex flex-wrap items-center gap-2">
            {series.map((item, index) => (
              <span key={index} className="inline-flex items-center gap-1 text-caption text-ink-tertiary">
                <span
                  className="h-2 w-2 shrink-0 rounded-full"
                  style={{ background: CHART_COLORS[index % CHART_COLORS.length] }}
                />
                {item.name || `序列 ${index + 1}`}
              </span>
            ))}
          </div>
        ) : null}
      </div>

      <ChartContainer config={config} className="aspect-auto h-56 w-full">
        {kind === "line" ? (
          <LineChart data={rows} margin={margin}>
            <CartesianGrid strokeDasharray="3 3" />
            <XAxis dataKey="x" {...axisProps} />
            <YAxis {...axisProps} width={36} />
            <ChartTooltip content={<ChartTooltipContent />} />
            {series.map((_, index) => (
              <Line
                key={index}
                type="monotone"
                dataKey={`v${index}`}
                stroke={`var(--color-v${index})`}
                strokeWidth={2}
                dot={rows.length <= 24}
                connectNulls
                isAnimationActive={false}
              />
            ))}
          </LineChart>
        ) : kind === "bar" ? (
          <BarChart data={rows} margin={margin}>
            <CartesianGrid strokeDasharray="3 3" />
            <XAxis dataKey="x" {...axisProps} />
            <YAxis {...axisProps} width={36} />
            <ChartTooltip content={<ChartTooltipContent />} />
            {series.map((_, index) => (
              <Bar key={index} dataKey={`v${index}`} fill={`var(--color-v${index})`} radius={[3, 3, 0, 0]} />
            ))}
          </BarChart>
        ) : (
          <ScatterChart margin={margin}>
            <CartesianGrid strokeDasharray="3 3" />
            <XAxis type="number" dataKey="x" name={chart.xLabel || "x"} {...axisProps} />
            <YAxis type="number" dataKey="y" width={36} {...axisProps} />
            <ChartTooltip content={<ChartTooltipContent />} />
            {series.map((item, index) => (
              <Scatter
                key={index}
                name={item.name || `序列 ${index + 1}`}
                data={seriesPoints(item)}
                fill={`var(--color-v${index})`}
                isAnimationActive={false}
              />
            ))}
          </ScatterChart>
        )}
      </ChartContainer>

      {chart.xLabel || chart.yLabel ? (
        <p className="text-caption text-ink-tertiary">
          {[chart.xLabel ? `横轴：${chart.xLabel}` : "", chart.yLabel ? `纵轴：${chart.yLabel}` : ""]
            .filter(Boolean)
            .join(" · ")}
        </p>
      ) : null}
    </div>
  )
})

// ---- 外链胶囊 ----

const LINK_KIND_ICON = {
  video: PlayCircle,
  doc: BookOpen,
  exercise: Target,
} as const

/** 外链胶囊：视频带播放图标；地址不可信（非 http/相对路径）的直接不渲染 */
const LinkPills = memo(function LinkPills({ links }: { links: EntityLink[] }) {
  const items = asArray<EntityLink>(links).filter(
    (link) => link && typeof link === "object" && isSafeUrl(link.url),
  )
  if (!items.length) return null

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {items.map((link, index) => {
        const Icon = LINK_KIND_ICON[link.kind ?? "doc"] ?? ExternalLink
        return (
          <a
            key={`${link.url}-${index}`}
            href={link.url}
            target="_blank"
            rel="noopener noreferrer"
            className={cn(
              "inline-flex h-6 items-center gap-1 rounded-full border px-2.5 text-caption transition-colors",
              link.kind === "video"
                ? "border-ember/40 bg-ember-subtle text-ember hover:border-ember/60"
                : "border-line-soft bg-paper text-ink-soft hover:border-sea/40 hover:text-sea",
            )}
          >
            <Icon className="w-3 h-3 shrink-0" strokeWidth={2} />
            <span className="max-w-[16rem] truncate">{link.label || link.url}</span>
          </a>
        )
      })}
    </div>
  )
})

// ---- 出错兜底 ----

/**
 * 插件扩展的渲染兜底。
 *
 * `extensions` 是后端插件产出的外部输入，字段类型不对（该是数组给了对象、
 * 该是数字给了字符串）都可能让某个渲染器抛异常。没有边界时 React 会卸载整棵树
 * → 整页白屏；有了它，只把这一块换成一行灰字，题目和作答区照常可用。
 */
export class ExtensionErrorBoundary extends Component<
  { children: ReactNode; label?: string; className?: string },
  { failed: boolean }
> {
  state: { failed: boolean } = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.warn("[EntityExtensions] 扩展渲染失败", this.props.label, error, info.componentStack)
  }

  render() {
    if (this.state.failed) {
      return (
        <p
          className={cn(
            "inline-flex items-center gap-1 text-caption text-ink-disabled",
            this.props.className,
          )}
        >
          <AlertTriangle className="w-3 h-3 shrink-0" strokeWidth={2} />
          这部分扩展内容暂时显示不出来
        </p>
      )
    }
    return this.props.children
  }
}

// ---- 汇总渲染 ----

/**
 * 渲染一个实体的全部插件扩展；没有扩展时返回 null（不占位）。
 *
 * 每个插件各占一层 ErrorBoundary：某个插件的扩展渲染崩了只丢它自己那块，
 * 外面的兜底再保一层，绝不让插件数据把整页打白。
 */
export const EntityExtensionsView = memo(function EntityExtensionsView({
  extensions,
  className,
}: {
  extensions?: EntityExtensions | null
  className?: string
}) {
  if (!extensions || typeof extensions !== "object") return null
  const entries = Object.entries(extensions).filter(
    ([, data]) => data && typeof data === "object",
  )
  if (!entries.length) return null

  const blocks = entries.map(([pluginId, data]) => {
    // 插件给的是外部输入：数组键一律 asArray（对象 / null / 字符串都当空）
    const audios = asArray<EntityAudio>(data.audio)
    const words = asArray<EntityWord>(data.words)
    const links = asArray<EntityLink>(data.links)
    const dict = data.dict && typeof data.dict === "object" ? data.dict : undefined
    const paper = data.paper && typeof data.paper === "object" ? data.paper : undefined
    const card = data.card && typeof data.card === "object" ? data.card : undefined
    const chart = data.chart && typeof data.chart === "object" ? data.chart : undefined
    // M1 player：`{src, label?, cues?}` 或 `{audio:{src,label?}, cues?}`；
    // 清洗后没有可用信息返回 null（整块跳过），有 label/无 src 时由 Player 画空态。
    const player = normalizePlayerExtension(data.player)
    if (
      !audios.length &&
      !words.length &&
      !dict &&
      !paper &&
      !card &&
      !chart &&
      !player &&
      !links.length
    ) {
      return null
    }
    return (
      <ExtensionErrorBoundary key={pluginId} label={pluginId}>
        <div className="space-y-2" data-plugin={pluginId}>
          {audios.length || words.length || dict ? (
            <div className="flex flex-wrap items-center gap-2">
              {audios.map((audio, i) => (
                <AudioButton key={`a${i}`} audio={audio} />
              ))}
              {words.map((word, i) => (
                <WordChip key={`w${i}`} word={word} />
              ))}
              {dict ? <DictCard dict={dict} /> : null}
            </div>
          ) : null}
          {player ? (
            <Player src={absoluteUrl(player.src)} label={player.label} cues={player.cues} />
          ) : null}
          {card ? <CardView card={card} /> : null}
          {chart ? <ChartView chart={chart} /> : null}
          {paper ? <PaperView paper={paper} /> : null}
          {links.length ? <LinkPills links={links} /> : null}
        </div>
      </ExtensionErrorBoundary>
    )
  })

  return (
    <ExtensionErrorBoundary>
      <div className={cn("space-y-2", className)}>{blocks}</div>
    </ExtensionErrorBoundary>
  )
})
