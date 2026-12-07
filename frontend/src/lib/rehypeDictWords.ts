/**
 * rehype 插件：把 Markdown 文本节点里的英文单词包成 `<span data-word="word">`。
 *
 * 只处理**纯文本节点**，并跳过代码、链接、公式等不应查词的位置；
 * KaTeX 渲染出来的节点（class 含 katex/math）整棵子树跳过。
 *
 * 事件委托在容器上做（见 DictHover），所以这里不挂任何 handler；每个词只是一个
 * span。给一屏最多 MAX_WORDS 个词加标记，避免超长文档把 DOM 撑大。
 */

const WORD_RE = /([A-Za-z][A-Za-z'’-]*)/g
const MIN_WORD_LENGTH = 3
const MAX_WORDS = 800

/** 这些标签的文字不查词（代码/链接/公式/输入框等） */
const SKIP_TAGS = new Set([
  "code",
  "pre",
  "a",
  "script",
  "style",
  "textarea",
  "kbd",
  "samp",
  "math",
  "annotation",
  "semantics",
  "mjx-container",
  "svg",
])

type HastNode = {
  type?: string
  tagName?: string
  value?: string
  properties?: Record<string, unknown>
  children?: HastNode[]
}

type HastElement = HastNode & { type: "element"; tagName: string; children: HastNode[] }

function textNode(value: string): HastNode {
  return { type: "text", value }
}

function wordSpan(word: string, text: string): HastElement {
  return {
    type: "element",
    tagName: "span",
    properties: { dataWord: word },
    children: [textNode(text)],
  }
}

/** 把一个文本节点的英文单词包成 span；不改变原文内容/顺序。 */
export function wrapWordsInText(text: string, budget: { left: number }): HastNode[] {
  const out: HastNode[] = []
  let cursor = 0
  for (const match of text.matchAll(WORD_RE)) {
    const start = match.index ?? 0
    const raw = match[0]
    const word = raw.toLowerCase()
    if (start > cursor) out.push(textNode(text.slice(cursor, start)))
    if (word.length >= MIN_WORD_LENGTH && budget.left > 0) {
      budget.left -= 1
      out.push(wordSpan(word, raw))
    } else {
      out.push(textNode(raw))
    }
    cursor = start + raw.length
  }
  if (cursor < text.length) out.push(textNode(text.slice(cursor)))
  return out
}

function classNameOf(node: HastNode): string {
  const value = node.properties?.className
  if (Array.isArray(value)) return value.join(" ")
  return typeof value === "string" ? value : ""
}

function walk(node: HastNode, blocked: boolean, budget: { left: number }): void {
  if (!Array.isArray(node.children) || node.children.length === 0) return
  const next: HastNode[] = []
  for (const child of node.children) {
    if (child?.type === "element") {
      const tag = String(child.tagName || "").toLowerCase()
      const skip =
        blocked ||
        SKIP_TAGS.has(tag) ||
        /(^|\s)(katex|math|katex-display)(\s|$)/.test(classNameOf(child))
      walk(child, skip, budget)
      next.push(child)
      continue
    }
    if (child?.type === "text" && !blocked && budget.left > 0) {
      next.push(...wrapWordsInText(String(child.value || ""), budget))
      continue
    }
    next.push(child)
  }
  node.children = next
}

/** rehype 插件工厂：`rehypePlugins={[rehypeDictWords]}`。 */
export function rehypeDictWords() {
  return (tree: HastNode) => {
    walk(tree, false, { left: MAX_WORDS })
  }
}

export const DICT_WORDS_MAX = MAX_WORDS
