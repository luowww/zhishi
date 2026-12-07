/**
 * 解析 Tina 回复里的伴读指令：
 *
 *   [[jump:3]]            跳到伴读第 3 段（**1-based 段序号**，与 DocsCanvas.jumpTo 约定一致；
 *                         壳层原样传数字，不减 1，越界由画布夹紧）
 *   [[highlight:关键词]]   在伴读里高亮关键词
 *   [[import:书名]]        建议把一本书导入资料库（壳层弹确认）
 *
 * 指令不能展示给用户看：展示文本用返回的 `text`（已剔除指令、收拾空白）。
 */

import type { ReaderCommand } from "./canvas/types"

/** `[[ kind : arg ]]`，arg 允许中文/空格，但不能跨行，防止吞掉正文 */
const COMMAND_RE = /\[\[\s*(jump|highlight|import)\s*:\s*([^\]\n]*?)\s*\]\]/gi

/** 指令被删掉后留下的占位符（私用区字符，正文里不会出现；避开控制字符以免 lint 报错） */
const PLACEHOLDER = "\uE000"
const PLACEHOLDER_LINE_RE = /[ \t]*\uE000[ \t]*/g

export type ParsedReply = {
  /** 去掉指令后的展示文本 */
  text: string
  /** 按出现顺序排列的指令 */
  commands: ReaderCommand[]
}

/** 逐行清理占位符：保留缩进（Markdown 列表靠它），不要把空行留成大洞 */
function cleanupPlaceholders(marked: string): string {
  const lines: string[] = []
  for (const line of marked.split("\n")) {
    if (!line.includes(PLACEHOLDER)) {
      lines.push(line)
      continue
    }
    const indent = line.match(/^[ \t]*/)?.[0] ?? ""
    const rest = line
      .slice(indent.length)
      .replace(PLACEHOLDER_LINE_RE, " ")
      .replace(/[ \t]+$/, "")
      .replace(/^[ \t]+/, "")
    if (rest) lines.push(indent + rest)
  }
  return lines
    .join("\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

export function parseReplyCommands(raw: string): ParsedReply {
  const commands: ReaderCommand[] = []
  const source = raw ?? ""

  const marked = source.replace(COMMAND_RE, (_match, rawKind: string, rawArg: string) => {
    const kind = rawKind.toLowerCase()
    const arg = rawArg.trim()
    if (kind === "jump") {
      const index = Number.parseInt(arg, 10)
      // jump 是 1-based 段序号；解析成非负整数就认，越界交给 DocsCanvas 夹紧
      if (Number.isFinite(index) && index >= 0) commands.push({ type: "jump", index })
      return PLACEHOLDER
    }
    if (kind === "highlight") {
      if (arg) commands.push({ type: "highlight", word: arg })
      return PLACEHOLDER
    }
    commands.push({ type: "import", name: arg || undefined })
    return PLACEHOLDER
  })

  return { text: cleanupPlaceholders(marked), commands }
}
