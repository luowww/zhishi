import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { BookPlus, Loader2, Pause, Volume2 } from "lucide-react"
import { cn } from "@/lib/utils"
import { getLookupDelayMs } from "@/lib/readingPrefs"
import { speakText, stopSpeaking } from "@/lib/speech"
import { lookupDict, peekDict, type EnglishDictEntry } from "@/lib/englishDict"
import { addWordToDeck } from "@/lib/englishWordbook"
import { useEnglishDictAvailable } from "@/lib/dictAvailability"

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
 *
 * 词条卡用 portal 渲染到 `document.body`：`position: fixed` 在带 transform 的祖先里
 * 会变成相对该祖先定位（截图里飘到别的卡片旁边就是这么来的），portal 后坐标才是
 * 真正的视口坐标；再按视口夹取/空间不够翻到上方，滚动/点外部/Esc 关闭。
 */

/** 单词匹配：字母开头，允许撇号和连字符（don't / well-known） */
const WORD_RE = /([A-Za-z][A-Za-z'’-]*)/g
/** 一屏正文里最多给这么多个词挂 tooltip */
const MAX_HOVER_WORDS = 800
/** 少于 3 个字母的词（a / an / of）不值得查 */
const MIN_WORD_LENGTH = 3
/** 词条卡宽度（与 className 的 w-[240px] 保持一致） */
const TIP_WIDTH = 240
/** 鼠标移开后延迟关闭：留出从词移到卡片上的时间 */
const CLOSE_DELAY_MS = 220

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

/** 锚点：单词在视口里的矩形（只在事件回调里取，不持久化 DOMRect 对象） */
type Anchor = { left: number; top: number; width: number; height: number }

type Hover = { word: string; anchor: Anchor }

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
  const dictAvailable = useEnglishDictAvailable()
  const tokens = useMemo(() => tokenize(text || ""), [text])
  const [hover, setHover] = useState<Hover | null>(null)
  const [tipPos, setTipPos] = useState<{ left: number; top: number } | null>(null)
  const [entry, setEntry] = useState<EnglishDictEntry | null>(null)
  const [loading, setLoading] = useState(false)
  const [playing, setPlaying] = useState(false)
  const [speakFailed, setSpeakFailed] = useState(false)
  const [addingWord, setAddingWord] = useState(false)
  const [wordSaved, setWordSaved] = useState(false)
  const [saveError, setSaveError] = useState("")
  const timer = useRef<number | null>(null)
  const closeTimer = useRef<number | null>(null)
  const rootRef = useRef<HTMLSpanElement | null>(null)
  const tipRef = useRef<HTMLSpanElement | null>(null)

  useEffect(() => stopSpeaking, [])
  useEffect(() => {
    return () => {
      if (timer.current !== null) window.clearTimeout(timer.current)
      if (closeTimer.current !== null) window.clearTimeout(closeTimer.current)
    }
  }, [])

  const cancelClose = useCallback(() => {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current)
      closeTimer.current = null
    }
  }, [])

  const scheduleClose = useCallback(() => {
    cancelClose()
    closeTimer.current = window.setTimeout(() => {
      closeTimer.current = null
      setHover(null)
      setTipPos(null)
    }, CLOSE_DELAY_MS)
  }, [cancelClose])

  const animateIn = useCallback(() => {
    if (timer.current !== null) window.clearTimeout(timer.current)
  }, [])

  const open = useCallback(
    (word: string, target: HTMLElement) => {
      const rect = target.getBoundingClientRect()
      setTipPos(null)
      setWordSaved(false)
      setSaveError("")
      setHover({
        word,
        anchor: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
      })
      cancelClose()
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
    [cancelClose, dictUrl],
  )

  // 卡片渲染后才知道高度：按「下方放不下就翻到上方」计算，并水平夹在视口内。
  useLayoutEffect(() => {
    if (!hover || !tipRef.current) return
    const height = tipRef.current.offsetHeight || 90
    const vw = window.innerWidth
    const vh = window.innerHeight
    const left = Math.min(
      Math.max(8, hover.anchor.left + hover.anchor.width / 2 - TIP_WIDTH / 2),
      Math.max(8, vw - TIP_WIDTH - 8),
    )
    // 按用户反馈：优先显示在单词上方；上方放不下才降到下方
    const above = hover.anchor.top - height - 6
    const below = hover.anchor.top + hover.anchor.height + 6
    const top = above >= 8 ? above : Math.min(below, Math.max(8, vh - height - 8))
    setTipPos((prev) =>
      prev && prev.left === left && prev.top === top ? prev : { left, top },
    )
  }, [hover, entry, loading])

  // 滚动/窗口变化/点外部/Esc 关闭（固定定位的卡片不跟随滚动，留着就会"飘"）
  useEffect(() => {
    if (!hover) return

    const closeNow = () => {
      cancelClose()
      setHover(null)
      setTipPos(null)
    }
    const onScroll = () => closeNow()
    const onResize = () => closeNow()
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null
      if (!target) return
      if (rootRef.current?.contains(target)) return
      if (tipRef.current?.contains(target)) return
      closeNow()
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeNow()
    }

    window.addEventListener("scroll", onScroll, true)
    window.addEventListener("resize", onResize)
    document.addEventListener("pointerdown", onPointerDown, true)
    document.addEventListener("keydown", onKeyDown)
    return () => {
      window.removeEventListener("scroll", onScroll, true)
      window.removeEventListener("resize", onResize)
      document.removeEventListener("pointerdown", onPointerDown, true)
      document.removeEventListener("keydown", onKeyDown)
    }
  }, [hover, cancelClose])

  const onMouseOver = useCallback(
    (e: React.MouseEvent<HTMLSpanElement>) => {
      const target = (e.target as HTMLElement).closest<HTMLElement>("[data-word]")
      const word = target?.dataset.word
      if (!target || !word || word === hover?.word) return
      cancelClose()
      if (timer.current !== null) window.clearTimeout(timer.current)
      // 手一划而过不查词：停在这个词上 120ms 才发请求
      timer.current = window.setTimeout(() => open(word, target), getLookupDelayMs())
    },
    [cancelClose, hover?.word, open],
  )

  const onMouseOut = useCallback(
    (e: React.MouseEvent<HTMLSpanElement>) => {
      // 移到词条卡里不算离开（卡片在 portal 里）
      const related = e.relatedTarget as Node | null
      if (related && (tipRef.current?.contains(related) || rootRef.current?.contains(related))) {
        return
      }
      animateIn()
      scheduleClose()
    },
    [animateIn, scheduleClose],
  )

  const toggleSpeak = useCallback(
    (word: string) => {
      if (playing) {
        stopSpeaking()
        setPlaying(false)
        return
      }
      setPlaying(true)
      setSpeakFailed(false)
      const ok = speakText(word, "en-US", () => setPlaying(false))
      if (!ok) {
        setPlaying(false)
        setSpeakFailed(true)
      }
    },
    [playing],
  )

  const onClick = useCallback(
    (e: React.MouseEvent<HTMLSpanElement>) => {
      const target = (e.target as HTMLElement).closest<HTMLElement>("[data-word]")
      const word = target?.dataset.word
      if (!target || !word) return
      // 点击 = 打开词条卡 + 发音（之前只发音，用户以为没反应）
      if (hover?.word !== word) open(word, target)
      toggleSpeak(word)
    },
    [hover?.word, open, toggleSpeak],
  )

  // 插件停用/卸载后立即收起词条卡（组件本身可能还挂在页面上）
  useEffect(() => {
    if (dictAvailable) return
    setHover(null)
    setTipPos(null)
    setPlaying(false)
  }, [dictAvailable])

  const showEntry = entry && hover && entry.word === hover.word ? entry : null
  const meanings = showEntry?.meanings ?? []

  const addToWordbook = useCallback(async () => {
    if (!showEntry || !meanings.length || addingWord) return
    setAddingWord(true)
    setSaveError("")
    const res = await addWordToDeck({
      word: showEntry.word,
      phonetic: showEntry.phonetic,
      meanings,
    })
    setAddingWord(false)
    if (!res.ok) {
      setSaveError(res.error || "保存失败")
      return
    }
    setWordSaved(true)
  }, [addingWord, meanings, showEntry])

  // 字典不可用：退化成纯文本；必须在所有 Hook 之后返回，避免 Hook 顺序变化。
  if (!dictAvailable) {
    return <span className={className}>{text}</span>
  }

  const tooltip =
    hover && typeof document !== "undefined"
      ? createPortal(
          <span
            ref={tipRef}
            role="tooltip"
            style={tipPos ?? { left: -9999, top: -9999, visibility: "hidden" }}
            className="fixed z-[60] w-[240px] rounded-lg border border-line-soft bg-paper px-2.5 py-2 shadow-lg"
            onMouseEnter={cancelClose}
            onMouseLeave={scheduleClose}
          >
            <span className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation()
                  toggleSpeak(hover.word)
                }}
                title={playing ? "停止发音" : `朗读 ${hover.word}`}
                aria-label={playing ? "停止发音" : `朗读 ${hover.word}`}
                className={cn(
                  "inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full transition-colors",
                  playing
                    ? "text-sea hover:text-sea/80"
                    : "text-ink-tertiary hover:text-sea",
                )}
              >
                {playing ? (
                  <Pause className="w-3 h-3" strokeWidth={2} />
                ) : (
                  <Volume2 className="w-3 h-3" strokeWidth={2} />
                )}
              </button>
              <span className="font-display text-small text-ink">{hover.word}</span>
              {showEntry?.phonetic ? (
                <span className="text-caption text-ink-tertiary">{showEntry.phonetic}</span>
              ) : null}
              {loading ? (
                <Loader2 className="w-3 h-3 animate-spin text-ink-tertiary" strokeWidth={2} />
              ) : null}
            </span>
            <span className="mt-1 block text-caption leading-5 text-ink-soft">
              {meanings.length
                ? meanings.join("；")
                : loading
                  ? "查询中…"
                  : "没查到释义（可以点一下听发音）"}
            </span>
            {meanings.length > 0 ? (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation()
                  void addToWordbook()
                }}
                disabled={addingWord || wordSaved}
                className="mt-1.5 inline-flex items-center gap-1 rounded-md border border-line-light px-2 py-1 text-[11px] text-ink-soft transition-colors hover:border-sea/40 hover:text-sea disabled:opacity-70"
              >
                {addingWord ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <BookPlus className="h-3 w-3" />
                )}
                {wordSaved ? "已加入词表" : addingWord ? "保存中…" : "加入词表"}
              </button>
            ) : null}
            {saveError ? (
              <span className="mt-0.5 block text-caption text-danger">{saveError}</span>
            ) : null}
            {speakFailed ? (
              <span className="mt-0.5 block text-caption text-ink-tertiary">
                当前设备不支持发音
              </span>
            ) : null}
          </span>,
          document.body,
        )
      : null

  return (
    <span
      ref={rootRef}
      className={cn("relative", className)}
      onMouseOver={onMouseOver}
      onMouseOut={onMouseOut}
      onClick={onClick}
    >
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
      {tooltip}
    </span>
  )
})
