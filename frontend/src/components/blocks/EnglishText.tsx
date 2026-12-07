import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Loader2, Volume2 } from "lucide-react"
import { cn } from "@/lib/utils"
import { speakText, stopSpeaking } from "@/lib/speech"
import { lookupDict, peekDict, type EnglishDictEntry } from "@/lib/englishDict"

/**
 * 英文正文：把正文里的单词变成可悬浮的词条。
 *
 * 卷面、阅读材料这类正文不能按「生词 chip」渲染——整页都是英文，得逐词识别：
 *
 * - **hover 才查**：鼠标移到词上才开始查释义（命中缓存时同步回显，不发请求）；
 * - **事件委托**：只在外层挂一对 mouseover/mouseout，不给每个词挂 handler；
 *   一页几百个词也只渲染 `span[data-word]`，不挂 React 状态；
 * - **有上限**：一页最多给 `MAX_HOVER_WORDS` 个词挂 tooltip，剩下的按纯文本渲染
 *   （超长文档不至于把 DOM 撑爆）；
 * - **点一下发音**：和 WordChip 一致，用浏览器 TTS，插件只给 `{text, lang}`。
 *
 * 释义请求走 `lib/englishDict.ts` 的缓存 + 并发合并。
 */

/** 单词匹配：字母开头，允许撇号和连字符（don't / well-known） */
const WORD_RE = /([A-Za-z][A-Za-z'’-]*)/g
/** 一屏正文里最多给这么多个词挂 tooltip */
const MAX_HOVER_WORDS = 800
/** 少于 3 个字母的词（a / an / of）不值得查 */
const MIN_WORD_LENGTH = 3

type Token = { text: string; word?: string }

function tokenize(text: string): Token[] {
  const tokens: Token[] = []
  let hoverable = 0
  let cursor = 0
  for (const match of text.matchAll(WORD_RE)) {
    const start = match.index ?? 0
    if (start > cursor) tokens.push({ text: text.slice(cursor, start) })
    const raw = match[0]
    const word = raw.toLowerCase()
    const lookupable = word.length >= MIN_WORD_LENGTH && hoverable < MAX_HOVER_WORDS
    if (lookupable) hoverable += 1
    tokens.push({ text: raw, word: lookupable ? word : undefined })
    cursor = start + raw.length
  }
  if (cursor < text.length) tokens.push({ text: text.slice(cursor) })
  return tokens
}

type Hover = { word: string; left: number; top: number }

export const EnglishText = memo(function EnglishText({
  text,
  dictUrl,
  className,
}: {
  text: string
  /** 插件给的查词地址模板（不传就用英语插件默认接口） */
  dictUrl?: (word: string) => string | undefined
  className?: string
}) {
  const tokens = useMemo(() => tokenize(text || ""), [text])
  const [hover, setHover] = useState<Hover | null>(null)
  const [entry, setEntry] = useState<EnglishDictEntry | null>(null)
  const [loading, setLoading] = useState(false)
  const [playing, setPlaying] = useState(false)
  const timer = useRef<number | null>(null)

  useEffect(() => stopSpeaking, [])
  useEffect(() => {
    return () => {
      if (timer.current !== null) window.clearTimeout(timer.current)
    }
  }, [])

  const open = useCallback(
    (word: string, target: HTMLElement) => {
      const rect = target.getBoundingClientRect()
      setHover({
        word,
        left: Math.max(8, Math.min(rect.left, window.innerWidth - 260)),
        top: rect.bottom + 6,
      })
      const cached = peekDict(word)
      if (cached) {
        setEntry(cached)
        setLoading(false)
        return
      }
      setEntry(null)
      setLoading(true)
      void lookupDict(word, dictUrl?.(word)).then((data) => {
        setEntry(data)
        setLoading(false)
      })
    },
    [dictUrl],
  )

  const onMouseOver = useCallback(
    (e: React.MouseEvent<HTMLSpanElement>) => {
      const target = (e.target as HTMLElement).closest<HTMLElement>("[data-word]")
      const word = target?.dataset.word
      if (!target || !word || word === hover?.word) return
      if (timer.current !== null) window.clearTimeout(timer.current)
      // 手一划而过不查词：停在这个词上 120ms 才发请求
      timer.current = window.setTimeout(() => open(word, target), 120)
    },
    [hover?.word, open],
  )

  const onMouseOut = useCallback(() => {
    if (timer.current !== null) window.clearTimeout(timer.current)
    setHover(null)
  }, [])

  const onClick = useCallback(
    (e: React.MouseEvent<HTMLSpanElement>) => {
      const target = (e.target as HTMLElement).closest<HTMLElement>("[data-word]")
      const word = target?.dataset.word
      if (!target || !word) return
      // 点击 = 打开词条卡 + 发音（之前只发音，用户以为没反应）
      if (hover?.word !== word) open(word, target)
      setPlaying(true)
      const ok = speakText(word, "en-US", () => setPlaying(false))
      if (!ok) setPlaying(false)
    },
    [hover?.word, open],
  )

  const showEntry = entry && hover && entry.word === hover.word ? entry : null
  const meanings = showEntry?.meanings ?? []

  return (
    <span className={cn("relative", className)} onMouseOver={onMouseOver} onMouseOut={onMouseOut} onClick={onClick}>
      {tokens.map((token, i) =>
        token.word ? (
          <span
            key={i}
            data-word={token.word}
            className="cursor-help rounded-sm underline decoration-dotted decoration-line-soft underline-offset-2 hover:bg-sea-subtle/60 hover:text-sea"
          >
            {token.text}
          </span>
        ) : (
          <span key={i}>{token.text}</span>
        ),
      )}

      {hover ? (
        <span
          role="tooltip"
          style={{ left: hover.left, top: hover.top }}
          className="fixed z-50 w-[240px] rounded-lg border border-line-soft bg-paper px-2.5 py-2 shadow-lg"
        >
          <span className="flex items-center gap-1.5">
            <Volume2 className={cn("w-3 h-3 shrink-0", playing ? "text-sea" : "text-ink-tertiary")} strokeWidth={2} />
            <span className="font-display text-small text-ink">{hover.word}</span>
            {showEntry?.phonetic ? (
              <span className="text-caption text-ink-tertiary">{showEntry.phonetic}</span>
            ) : null}
            {loading ? <Loader2 className="w-3 h-3 animate-spin text-ink-tertiary" strokeWidth={2} /> : null}
          </span>
          <span className="mt-1 block text-caption leading-5 text-ink-soft">
            {meanings.length
              ? meanings.join("；")
              : loading
                ? "查询中…"
                : "没查到释义（可以点一下听发音）"}
          </span>
        </span>
      ) : null}
    </span>
  )
})
