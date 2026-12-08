/**
 * 流式输出里的 ```html 代码块处理。
 *
 * - 已闭合的块直接保留：Markdown 立即把它渲染成内联画布，不必等整条消息结束；
 * - 未闭合的块先从正文里拿掉，返回已生成的部分 HTML，交给 StreamingInk
 *   边生成边在沙箱 iframe 里绘制（画布会随 token 生长）。
 */
export function maskStreamingHtml(text: string): {
  text: string
  drawing: boolean
  streamingHtml?: string
} {
  if (!text || !text.includes("```")) return { text, drawing: false }
  let drawing = false
  let streamingHtml: string | undefined
  const out = text.replace(/```html\b[\s\S]*?(?:```|$)/gi, (block) => {
    const trimmed = block.trimEnd()
    const closed = trimmed.length > 7 && trimmed.endsWith("```")
    if (closed) return block + "\n"
    drawing = true
    // 去掉开始的 ```html，保留后面已经生成的内容
    const body = block.replace(/^```html\b[^\n]*\n?/i, "")
    // 只渲染到最后一个完整标签，避免半截属性/引号把外层脚本吞掉
    const cut = body.lastIndexOf(">")
    const safe = cut >= 0 ? body.slice(0, cut + 1) : ""
    if (safe.trim()) streamingHtml = safe
    return "\n"
  })
  return { text: out, drawing, streamingHtml }
}

