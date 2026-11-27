import { memo, useCallback, useEffect, useRef, useState } from "react"
import { Check, ChevronRight, FileText, Headphones, Loader2, Pause, Volume2 } from "lucide-react"
import { cn } from "@/lib/utils"
import { canSpeak, speakText, stopSpeaking } from "@/lib/speech"
import { lookupDict, rememberDict, type EnglishDictEntry } from "@/lib/englishDict"
import { EnglishText } from "@/components/blocks/EnglishText"
import { getApiBase, quizApi } from "@/lib/api"
import type {
  EntityAudio,
  EntityExtensionData,
  EntityExtensions,
  EntityPaper,
  EntityPaperQuestion,
  EntityWord,
  QuestionAnswerRecord,
} from "@/types"

/**
 * 插件扩展槽的通用渲染器。
 *
 * 后端插件（如「英语」）往实体的 `extensions` 里塞数据，前端只按固定键渲染：
 * audio → 发音按钮、words → 词条 chip、dict → 词典卡、paper → 卷子。
 *
 * **插件永远不碰前端代码**，加新领域（物理的受力图、化学的结构式）时只要复用
 * 已有键，或者在这里加一个新键 + 一个渲染器。
 */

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

  const pages = paper.pages ?? []
  const questions = paper.questions ?? []
  const audio = paper.audio ?? []
  const stats = paper.stats ?? {}
  const page = pages[Math.min(pageIndex, Math.max(pages.length - 1, 0))]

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
        <div className="space-y-1.5">
          {audio.map((item) => (
            <div key={item.id} className="flex items-center gap-2">
              <Headphones className="w-3.5 h-3.5 shrink-0 text-ink-tertiary" strokeWidth={2} />
              <span className="w-24 shrink-0 truncate text-caption text-ink-soft">{item.label || "听力"}</span>
              <audio controls preload="none" src={absoluteUrl(item.src)} className="h-8 min-w-0 flex-1" />
            </div>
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

// ---- 汇总渲染 ----

/** 渲染一个实体的全部插件扩展；没有扩展时返回 null（不占位） */
export const EntityExtensionsView = memo(function EntityExtensionsView({
  extensions,
  className,
}: {
  extensions?: EntityExtensions | null
  className?: string
}) {
  if (!extensions) return null
  const entries = Object.entries(extensions).filter(
    ([, data]) => data && typeof data === "object",
  )
  if (!entries.length) return null

  return (
    <div className={cn("space-y-2", className)}>
      {entries.map(([pluginId, data]) => {
        const audios = data.audio ?? []
        const words = data.words ?? []
        const dict = data.dict
        const paper = data.paper
        if (!audios.length && !words.length && !dict && !paper) return null
        return (
          <div key={pluginId} className="space-y-2" data-plugin={pluginId}>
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
            {paper ? <PaperView paper={paper} /> : null}
          </div>
        )
      })}
    </div>
  )
})
