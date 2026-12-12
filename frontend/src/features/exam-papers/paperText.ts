/**
 *
 * 试卷里更自然的写法是 `(1) ______`。这里只处理展示，不改题库原文。
 */
export function formatPaperText(text?: string | null): string {
  return String(text ?? "")
    .replace(/\\_/g, "_")
    .replace(/_(\d{1,3})_/g, "($1) ______")
    .replace(/\r\n/g, "\n")
    // Markdown 小标题不要以 ## 原文裸露
    .replace(/(^|\n)[ \t]*#{1,6}[ \t]*/g, "$1")
}

/** 把题干里拼进来的 [A]...[B]... 拆成选项；同时砍掉误粘的 Text N 正文。 */
export function parseInlineOptions(stem: string): {
  stem: string
  options: { key: string; text: string }[]
} {
  const raw = String(stem || "")
  const matches = [...raw.matchAll(/\[([A-D])\]\s*([^\[]*)/g)]
  if (matches.length < 2) return { stem: raw, options: [] }
  const first = matches[0].index ?? 0
  return {
    stem: raw.slice(0, first).trim(),
    options: matches.map((match) => {
      let text = String(match[2] || "")
      const cut = text.search(/\s*(?:#{1,6}\s*)?(?:Text|Section|Part)\s+\d+\b|\s*!\[|\s*##\s*第\s*\d+/i)
      if (cut >= 0) text = text.slice(0, cut)
      return { key: match[1], text: text.trim() }
    }),
  }
}
