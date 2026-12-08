import { cn } from "@/lib/utils"
import { MarkdownWithMath, markdownProseDangerClass } from "@/components/blocks/MarkdownWithMath"
import { ThinkingLabel } from "@/components/blocks/ThinkingLabel"
import { InlineHtmlFrame } from "@/components/blocks/InlineHtmlFrame"
import { maskStreamingHtml } from "@/components/blocks/streamingHtmlMask"

/** 按「字素」切分：中文/emoji 不会被切成半截（Intl 不可用时退回按码位）。 */
function graphemes(text: string): string[] {
  if (typeof Intl !== "undefined" && "Segmenter" in Intl) {
    return [...new Intl.Segmenter("zh", { granularity: "grapheme" }).segment(text)].map(
      (p) => p.segment,
    )
  }
  return Array.from(text)
}

/** 只有末尾这么多个字带渐显动画：够看出"在写"，又不必每帧重建整段 DOM。 */
const INK_TAIL = 18

/**
 * 流式输出的「墨迹」效果：末尾 INK_TAIL 个字包一层 `.stream-ink-char`
 * （模糊 4px + 透明 → 清晰，0.38s），前面已稳定的字原样输出。
 *
 * **已写完的段落走 MarkdownWithMath**：以前整段都是纯文本，模型一输出带 LaTeX
 * 的解题过程，用户就要盯着 `\begin{vmatrix}…` 的源码看到流式结束。现在按最后一个
 * 换行切开，换行之前的部分立刻按 markdown 渲染（公式、粗体、标题都成型），
 * 只有最后一行继续逐字渐显 —— 动画还在，但不至于整屏源码。
 *
 * 「正在绘图…」单独占一行：它是状态条，不是正文的一部分，
 * 之前 `inline-flex` 跟在文字流里，位置看着像乱入的小横条。
 */
export function StreamingInk({
  text,
  crimson = false,
  className,
}: {
  text: string
  crimson?: boolean
  className?: string
}) {
  const { text: visible, drawing, streamingHtml } = maskStreamingHtml(text)

  // 最后一个换行之后才是"正在写"的部分
  const lastBreak = visible.lastIndexOf("\n")
  const stable = lastBreak > 0 ? visible.slice(0, lastBreak + 1) : ""
  const live = visible.slice(stable.length)

  const chars = graphemes(live)
  const split = Math.max(0, chars.length - INK_TAIL)
  const head = chars.slice(0, split).join("")
  const tail = chars.slice(split)

  return (
    <div className={cn("leading-relaxed", crimson ? "text-danger" : "text-ink", className)}>
      {stable ? (
        <MarkdownWithMath proseClass={crimson ? markdownProseDangerClass : undefined}>
          {stable}
        </MarkdownWithMath>
      ) : null}
      <div className="whitespace-pre-wrap break-words">
        {head}
        {tail.map((ch, i) => (
          <span key={split + i} className="stream-ink-char">
            {ch}
          </span>
        ))}
      </div>
            {streamingHtml ? (
        <div className="mt-2 overflow-hidden rounded-lg border border-line-light bg-surface">
          <InlineHtmlFrame html={streamingHtml} />
          <div className="flex items-center gap-1 border-t border-line-light/70 px-2.5 py-1.5 text-caption text-ink-tertiary">
            <span className="w-1.5 h-1.5 shrink-0 rounded-full bg-sea animate-pulse" />
            正在绘制
          </div>
        </div>
      ) : drawing ? (
        <div className="mt-2 flex items-center gap-1 text-caption text-ink-tertiary">
          <span className="w-1.5 h-1.5 shrink-0 rounded-full bg-sea animate-pulse" />
          <ThinkingLabel prefix="姝ｅ湪缁樺浘" active />
        </div>
      ) : null}
    </div>
  )
}
