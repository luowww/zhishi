import { describe, expect, it } from "vitest"
import { rehypeDictWords, wrapWordsInText } from "./rehypeDictWords"

type Node = {
  type?: string
  tagName?: string
  value?: string
  properties?: Record<string, unknown>
  children?: Node[]
}

function text(value: string): Node {
  return { type: "text", value }
}

function el(tagName: string, children: Node[], properties: Record<string, unknown> = {}): Node {
  return { type: "element", tagName, properties, children }
}

function collectWords(node: Node, out: string[] = []): string[] {
  for (const child of node.children ?? []) {
    if (child.properties?.dataWord) out.push(String(child.properties.dataWord))
    collectWords(child, out)
  }
  return out
}

describe("rehypeDictWords", () => {
  it("把纯文本里的英文单词包成 span[data-word]，保留原文", () => {
    const tree = el("root", [el("p", [text("I like apple and banana.")])])
    rehypeDictWords()(tree)
    expect(collectWords(tree)).toEqual(["like", "apple", "and", "banana"])
    const flat = JSON.stringify(tree)
    expect(flat).toContain('"dataWord":"apple"')
  })

  it("跳过行内代码 / 代码块 / 链接 / 公式", () => {
    const tree = el("root", [
      el("p", [
        text("see "),
        el("code", [text("apple")]),
        text(" and "),
        el("a", [text("banana")]),
        text(" plus "),
        el("span", [text("cherry")], { className: ["katex"] }),
        text(" end"),
      ]),
      el("pre", [el("code", [text("durian")])]),
    ])
    rehypeDictWords()(tree)
    expect(collectWords(tree)).toEqual(["see", "and", "plus", "end"])
  })

  it("少于 3 个字母的词不包（a / an / of）", () => {
    const tree = el("root", [el("p", [text("a an of apple")])])
    rehypeDictWords()(tree)
    expect(collectWords(tree)).toEqual(["apple"])
  })

  it("wrapWordsInText 遵守预算，用完后保持纯文本", () => {
    const nodes = wrapWordsInText("apple banana cherry", { left: 1 })
    const words = nodes.flatMap((n) => (n.properties?.dataWord ? [String(n.properties.dataWord)] : []))
    expect(words).toEqual(["apple"])
    expect(nodes.map((n) => n.value ?? "").join("")).toContain("banana cherry")
  })

  it("不改动没有文本节点的结构", () => {
    const tree = el("root", [el("p", [], { className: ["empty"] })])
    expect(() => rehypeDictWords()(tree)).not.toThrow()
    expect(tree.children).toEqual([el("p", [], { className: ["empty"] })])
  })
})
