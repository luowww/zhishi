import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react"
import { createPortal } from "react-dom"
import { Loader2, Pause, Volume2 } from "lucide-react"
import { cn } from "@/lib/utils"
import { speakText, stopSpeaking } from "@/lib/speech"
import { lookupDict, peekDict, type EnglishDictEntry } from "@/lib/englishDict"
import { useEnglishDictAvailable } from "@/lib/dictAvailability"
import { WordDeckButton } from "./WordDeckButton"
import { getLookupDelayMs } from "@/lib/readingPrefs"

/**
 * 给一段已经渲染好的 Markdown 内容加「单词悬停查词」。
 *
 * 词是怎么来的：MarkdownWithMath 的 `dictWords` 打开后，rehypeDictWords 会把
 * 纯文本里的英文单词包成 `span[data-word]`。这里只挂**一对**事件委托，
 * 不按词挂 React 状态；卡片用 portal 到 body，坐标是真正的视口坐标。
 *
 * 位置规则（按用户反馈）：**优先显示在单词上方**；上方放不下才降到下方；
 * 水平夹在视口内。滚动/点外部/Esc 关闭。
 */

const TIP_WIDTH = 240
const CLOSE_DELAY_MS = 220

type Anchor = { left: number; top: number; width: number; height: number }
type Hover = { word: string; anchor: Anchor }

export const DictHover = memo(function DictHover({
  children,
  dictUrl,
  className,
}: {
  children: ReactNode
  /** 插件给的查词地址模板（不传就用英语插件默认接口） */
  dictUrl?: (word: string) => string | undefined
  className?: string
}) {
  const dictAvailable = useEnglishDictAvailable()
  const [hover, setHover] = useState<Hover | null>(null)
  const [tipPos, setTipPos] = useState<{ left: number; top: number } | null>(null)
  const [entry, setEntry] = useState<EnglishDictEntry | null>(null)
  const [loading, setLoading] = useState(false)
  const [playing, setPlaying] = useState(false)
  const [speakFailed, setSpeakFailed] = useState(false)


  const rootRef = useRef<HTMLDivElement | null>(null)
  const tipRef = useRef<HTMLSpanElement | null>(null)
  const timer = useRef<number | null>(null)
  const closeTimer = useRef<number | null>(null)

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

  const hide = useCallback(() => {
    cancelClose()
    setHover(null)
    setTipPos(null)
    setPlaying(false)
  }, [cancelClose])

  const scheduleClose = useCallback(() => {
    cancelClose()
    closeTimer.current = window.setTimeout(() => {
      closeTimer.current = null
      setHover(null)
      setTipPos(null)
      setPlaying(false)
    }, CLOSE_DELAY_MS)
  }, [cancelClose])

  const open = useCallback(
    (word: string, target: HTMLElement) => {
      const rect = target.getBoundingClientRect()
      setTipPos(null)
      setSpeakFailed(false)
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

  // 渲染后量高度：优先放上方，上方放不下再放下方；水平夹在视口内。
  useLayoutEffect(() => {
    if (!hover || !tipRef.current) return
    const height = tipRef.current.offsetHeight || 90
    const vw = window.innerWidth
    const vh = window.innerHeight
    const left = Math.min(
      Math.max(8, hover.anchor.left + hover.anchor.width / 2 - TIP_WIDTH / 2),
      Math.max(8, vw - TIP_WIDTH - 8),
    )
    const above = hover.anchor.top - height - 6
    const below = hover.anchor.top + hover.anchor.height + 6
    const top = above >= 8 ? above : Math.min(below, Math.max(8, vh - height - 8))
    setTipPos((prev) =>
      prev && prev.left === left && prev.top === top ? prev : { left, top },
    )
  }, [hover, entry, loading])

  useEffect(() => {
    if (!dictAvailable) {
      setHover(null)
      setTipPos(null)
      setPlaying(false)
    }
  }, [dictAvailable])

  useEffect(() => {
    if (!hover) return
    const onScroll = () => hide()
    const onResize = () => hide()
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null
      if (!target) return
      if (rootRef.current?.contains(target)) return
      if (tipRef.current?.contains(target)) return
      hide()
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") hide()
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
  }, [hide, hover])

  const onMouseOver = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (!dictAvailable) return
      const target = (e.target as HTMLElement).closest<HTMLElement>("[data-word]")
      const word = target?.dataset.word
      if (!target || !word || word === hover?.word) return
      cancelClose()
      if (timer.current !== null) window.clearTimeout(timer.current)
      timer.current = window.setTimeout(() => open(word, target), getLookupDelayMs())
    },
    [cancelClose, dictAvailable, hover?.word, open],
  )

  const onMouseOut = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      const related = e.relatedTarget as Node | null
      if (
        related &&
        (tipRef.current?.contains(related) || rootRef.current?.contains(related))
      ) {
        return
      }
      scheduleClose()
    },
    [scheduleClose],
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
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (!dictAvailable) return
      const target = (e.target as HTMLElement).closest<HTMLElement>("[data-word]")
      const word = target?.dataset.word
      if (!target || !word) return
      if (hover?.word !== word) open(word, target)
      toggleSpeak(word)
    },
    [dictAvailable, hover?.word, open, toggleSpeak],
  )

  const showEntry =
    entry && hover && entry.word.toLowerCase() === hover.word.toLowerCase() ? entry : null
  const meanings = showEntry?.meanings ?? []

  const tooltip =
    hover && dictAvailable && typeof document !== "undefined"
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
                  playing ? "text-sea hover:text-sea/80" : "text-ink-tertiary hover:text-sea",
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
              <WordDeckButton
                word={hover.word}
                phonetic={showEntry?.phonetic}
                meanings={meanings}
              />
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
    <div
      ref={rootRef}
      className={cn("relative", className)}
      onMouseOver={onMouseOver}
      onMouseOut={onMouseOut}
      onClick={onClick}
    >
      {children}
      {tooltip}
    </div>
  )
})
