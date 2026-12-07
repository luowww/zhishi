/**
 * 伴读指令解析：这些 token 绝不能漏到消息气泡里，jump 的 1-based 约定也不能被
 * 顺手 -1（DocsCanvas.jumpTo 内部再转 0-based）。
 */

import { describe, expect, it } from "vitest"

import { parseReplyCommands } from "./commands"

describe("parseReplyCommands", () => {
  it("没有指令时原样返回（只 trim）", () => {
    const parsed = parseReplyCommands("  这一段讲的是二叉树的遍历。\n")
    expect(parsed.commands).toEqual([])
    expect(parsed.text).toBe("这一段讲的是二叉树的遍历。")
  })

  it("剔除 [[jump]] 并保留 1-based 数字", () => {
    const parsed = parseReplyCommands("先看这一段：\n[[jump:3]]\n这一段的重点是中序遍历。")
    expect(parsed.commands).toEqual([{ type: "jump", index: 3 }])
    expect(parsed.text).toBe("先看这一段：\n这一段的重点是中序遍历。")
  })

  it("highlight 允许中文与空格", () => {
    const parsed = parseReplyCommands("我帮你把关键词标出来 [[highlight:中序遍历 算法]] 了。")
    expect(parsed.commands).toEqual([{ type: "highlight", word: "中序遍历 算法" }])
    expect(parsed.text).toBe("我帮你把关键词标出来 了。")
  })

  it("import 没写书名也能识别（name 为 undefined）", () => {
    const parsed = parseReplyCommands("[[import:学习科学导论]] 里讲得更好。")
    expect(parsed.commands).toEqual([{ type: "import", name: "学习科学导论" }])

    const noName = parseReplyCommands("[[import:]] 把这本书也加进来？")
    expect(noName.commands).toEqual([{ type: "import", name: undefined }])
  })

  it("同一回复多条指令按出现顺序排列", () => {
    const parsed = parseReplyCommands(
      "[[import:算法导论]]\n先读 [[highlight:红黑树]] 那节，再 [[jump:12]]。",
    )
    expect(parsed.commands).toEqual([
      { type: "import", name: "算法导论" },
      { type: "highlight", word: "红黑树" },
      { type: "jump", index: 12 },
    ])
    expect(parsed.text).not.toContain("[[")
  })

  it("非法 jump（不是数字 / 负数）丢弃，但不吞正文", () => {
    const parsed = parseReplyCommands("看这里 [[jump:abc]] 和 [[jump:-2]] 都不该生效。")
    expect(parsed.commands).toEqual([])
    expect(parsed.text).toBe("看这里 和 都不该生效。")
  })

  it("指令独占一行时整行删掉，不留空行", () => {
    const parsed = parseReplyCommands("先看这一段：\n[[jump:3]]\n这一段的重点是中序遍历。")
    expect(parsed.text).toBe("先看这一段：\n这一段的重点是中序遍历。")
  })

  it("保留 Markdown 列表缩进", () => {
    const parsed = parseReplyCommands("- 第一步\n  - 细项 [[highlight:关键]]\n- 第二步")
    expect(parsed.text).toBe("- 第一步\n  - 细项\n- 第二步")
  })

  it("指令不跨行：残缺的 [[ 原样保留", () => {
    const parsed = parseReplyCommands("开头 [[jump:3\n下一行")
    expect(parsed.commands).toEqual([])
    expect(parsed.text).toContain("[[jump:3")
  })
})
