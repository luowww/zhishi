import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { createPortal } from "react-dom"
import { Loader2, Pause, Volume2 } from "lucide-react"

import { lookupDict, peekDict, type EnglishDictEntry } from "@/lib/englishDict"
import { useEnglishDictAvailable } from "@/lib/dictAvailability"
import { speakText, stopSpeaking } from "@/lib/speech"
import { WordDeckButton } from "./WordDeckButton"
import { getLookupDelayMs } from "@/lib/readingPrefs"

type Anchor = { left: number; top: number; width: number; height: number }
type Hover = { word: string; fallback?: string; anchor: Anchor }
type Found = { word: string; fallback: string; anchor: Anchor }

const TIP_WIDTH = 240
const CLOSE_DELAY_MS = 220

function wordAtPoint(event: MouseEvent): Found | null {
  const doc = document as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null
    caretRangeFromPoint?: (x: number, y: number) => Range | null
  }
  let node: Node | null = null
  let offset = 0
  if (typeof doc.caretPositionFromPoint === "function") {
    const position = doc.caretPositionFromPoint(event.clientX, event.clientY)
    if (position) {
      node = position.offsetNode
      offset = position.offset
    }
  } else if (typeof doc.caretRangeFromPoint === "function") {
    const range = doc.caretRangeFromPoint(event.clientX, event.clientY)
    if (range) {
      node = range.startContainer
      offset = range.startOffset
    }
  }
  if (!node || node.nodeType !== Node.TEXT_NODE) return null
  const layer = (node.parentElement || node.parentNode) as HTMLElement | null
  if (!layer?.closest("[data-pdf-text-layer]")) return null
  // 使用整页文本层做分词：PDF 的文本 run 经常把 New / York 拆成两个 span，
  // 只看当前 text node 会漏掉地名。这里把光标位置映射到整页字符偏移。
  const pageRange = document.createRange()
  pageRange.selectNodeContents(layer)
  pageRange.setEnd(node, offset)
  const pageOffset = pageRange.toString().length
  const text = layer.textContent || ""
  const segmenter = new Intl.Segmenter("en", { granularity: "word" })
  const segments = Array.from(segmenter.segment(text))
  const target = segments.find(
    (item) =>
      item.isWordLike &&
      pageOffset >= item.index &&
      pageOffset <= item.index + item.segment.length,
  )
  if (!target) return null
  const wordItems = segments.filter((item) => item.isWordLike)
  const targetIndex = wordItems.findIndex((item) => item.index === target.index)
  if (targetIndex < 0) return null
  const capitalized = (item: Intl.SegmentData) => /^[A-Z]/.test(item.segment)
  // 地名/专有名词：在词典支持多词条目的前提下，优先尝试连续大写词组，
  // 例如 New York / United States。普通小写单词仍按单个词查。
  let picked: { start: number; end: number } = { start: targetIndex, end: targetIndex }
  for (let length = 4; length >= 2; length -= 1) {
    for (let startIndex = targetIndex - length + 1; startIndex <= targetIndex; startIndex += 1) {
      const endIndex = startIndex + length - 1
      if (startIndex < 0 || endIndex >= wordItems.length) continue
      const slice = wordItems.slice(startIndex, endIndex + 1)
      if (!slice.every(capitalized)) continue
      picked = { start: startIndex, end: endIndex }
      break
    }
    if (picked.start !== targetIndex || picked.end !== targetIndex) break
  }
  const phrase = wordItems
    .slice(picked.start, picked.end + 1)
    .map((item) => item.segment)
    .join(" ")
  // 词组可能跨多个 span，无法用一个 Range 精确框住；卡片锚在鼠标位置，
  // 仍保持贴近当前单词/地名。
  return {
    word: phrase,
    fallback: target.segment,
    anchor: {
      left: event.clientX - 50,
      top: event.clientY - 12,
      width: 100,
      height: 24,
    },
  }
}

/** 给 PDF 文本层加「悬停单词显示释义」，不影响原有划词/tip。 */
export function PdfWordHover({ children }: { children: ReactNode }) {
  const dictAvailable = useEnglishDictAvailable()
  const [hover, setHover] = useState<Hover | null>(null)
  const [tipPos, setTipPos] = useState<{ left: number; top: number } | null>(null)
  const [entry, setEntry] = useState<EnglishDictEntry | null>(null)
  const [loading, setLoading] = useState(false)
  const [playing, setPlaying] = useState(false)

  const rootRef = useRef<HTMLDivElement | null>(null)
  const tipRef = useRef<HTMLDivElement | null>(null)
  const openTimer = useRef<number | null>(null)
  const closeTimer = useRef<number | null>(null)

  const clearTimers = useCallback(() => {
    if (openTimer.current !== null) window.clearTimeout(openTimer.current)
    if (closeTimer.current !== null) window.clearTimeout(closeTimer.current)
    openTimer.current = null
    closeTimer.current = null
  }, [])

  const hide = useCallback(() => {
    clearTimers()
    setHover(null)
    setTipPos(null)
    setPlaying(false)
  }, [clearTimers])

  const open = useCallback((next: Hover) => {
    setHover(next)
    setEntry(null)
    setTipPos(null)
    const cached = peekDict(next.word)
    if (cached) {
      setEntry(cached)
      setLoading(false)
      return
    }
    setLoading(true)
    const fallbackWord = next.fallback
    void lookupDict(next.word).then(async (data) => {
      if (!data.meanings?.length && fallbackWord && fallbackWord !== next.word) {
        const fallbackEntry = await lookupDict(fallbackWord)
        setHover((current) => (current?.word === next.word ? { ...current, word: fallbackWord } : current))
        setEntry(fallbackEntry)
        setLoading(false)
        return
      }
      setEntry(data)
      setLoading(false)
    })
  }, [])

  useLayoutEffect(() => {
    if (!hover || !tipRef.current) return
    const height = tipRef.current.offsetHeight || 90
    const vw = window.innerWidth
    const vh = window.innerHeight
    const left = Math.min(
      Math.max(8, hover.anchor.left + hover.anchor.width / 2 - TIP_WIDTH / 2),
      Math.max(8, vw - TIP_WIDTH - 8),
    )
    // 词卡紧贴单词，避免鼠标从单词移到「加入词表」时跨过缝隙，
    // 中途扫到别的单词导致词卡切换。
    const above = hover.anchor.top - height
    const below = hover.anchor.top + hover.anchor.height
    const top = above >= 8 ? above : Math.min(below, Math.max(8, vh - height - 8))
    setTipPos((prev) => (prev && prev.left === left && prev.top === top ? prev : { left, top }))
  }, [hover, entry, loading])

  useEffect(() => {
    if (!dictAvailable) hide()
  }, [dictAvailable, hide])

  useEffect(() => {
    if (!hover) return
    const onScroll = () => hide()
    const onResize = () => hide()
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (!target) return
      if (rootRef.current?.contains(target) || tipRef.current?.contains(target)) return
      hide()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") hide()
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

  const onMouseMove = useCallback(
    (event: React.MouseEvent) => {
      if (!dictAvailable) return
      if (window.getSelection()?.toString()) {
        hide()
        return
      }
      const target = event.target as HTMLElement | null
      if (!target?.closest("[data-pdf-text-layer]")) return
      const found = wordAtPoint(event.nativeEvent)
      if (!found) return
      if (found.word === hover?.word) return
      // 每次移动都重新计时：必须停在同一单词上 200ms（可配置）才弹卡，
      // 不能在指针划过单词的瞬间立刻响应。
      if (openTimer.current !== null) window.clearTimeout(openTimer.current)
      openTimer.current = window.setTimeout(() => open(found), getLookupDelayMs())
    },
    [dictAvailable, hide, hover?.word, open],
  )

  const onMouseLeave = useCallback(() => {
    // 离开 PDF 文本层时先取消「待打开」的单词，防止鼠标移向词卡时
    // 扫到旁边单词又打开一个新词卡。
    if (openTimer.current !== null) {
      window.clearTimeout(openTimer.current)
      openTimer.current = null
    }
    if (closeTimer.current !== null) window.clearTimeout(closeTimer.current)
    closeTimer.current = window.setTimeout(hide, CLOSE_DELAY_MS)
  }, [hide])

  const showEntry =
    entry && hover && entry.word.toLowerCase() === hover.word.toLowerCase() ? entry : null
  const meanings = showEntry?.meanings ?? []

  const tooltip =
    hover && dictAvailable && typeof document !== "undefined"
      ? createPortal(
          <div
            ref={tipRef}
            role="tooltip"
            style={tipPos ?? { left: -9999, top: -9999, visibility: "hidden" }}
            className="fixed z-[60] w-[280px] max-h-[320px] overflow-y-auto rounded-lg border border-line-soft bg-paper px-2.5 py-2 shadow-lg"
            onMouseEnter={() => {
              if (closeTimer.current !== null) window.clearTimeout(closeTimer.current)
            }}
            onMouseLeave={onMouseLeave}
          >
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  if (playing) {
                    stopSpeaking()
                    setPlaying(false)
                    return
                  }
                  setPlaying(true)
                  const ok = speakText(hover.word, "en-US", () => setPlaying(false))
                  if (!ok) setPlaying(false)
                }}
                className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-ink-tertiary hover:text-sea"
                aria-label="朗读单词"
              >
                {playing ? <Pause className="h-3 w-3" /> : <Volume2 className="h-3 w-3" />}
              </button>
              <span className="font-display text-small text-ink">{hover.word}</span>
              {showEntry?.phonetic ? (
                <span className="text-caption text-ink-tertiary">{showEntry.phonetic}</span>
              ) : null}
              {loading ? <Loader2 className="h-3 w-3 animate-spin text-ink-tertiary" /> : null}
            </div>
            <div className="mt-1 max-h-[240px] overflow-y-auto pr-1 text-caption leading-5 text-ink-soft">
              {meanings.length
                ? meanings.join("；")
                : loading
                  ? "查询中…"
                  : "没查到释义"}
            </div>
            {meanings.length > 0 ? (
              <WordDeckButton
                word={hover.word}
                phonetic={showEntry?.phonetic}
                meanings={meanings}
              />
            ) : null}
          </div>,
          document.body,
        )
      : null

  return (
    <div
      ref={rootRef}
      className="contents"
      onMouseMove={onMouseMove}
      onMouseLeave={onMouseLeave}
    >
      {children}
      {tooltip}
    </div>
  )
}
