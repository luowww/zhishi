import { describe, expect, it } from "vitest"
import { getTinaSuggestions } from "./tinaSuggestions"

describe("getTinaSuggestions", () => {
  it.each([
    ["today", "今日 · 聚焦", "今天先攻哪一块？", ["/", "/home"]],
    ["calendar", "排期 · 节奏", "需要微调这周安排吗？", ["/calendar", "/tasks"]],
    ["library", "资料 · 伴读", "这份资料想从哪切入？", [
      "/library", "/library/folder", "/study", "/quiz", "/quiz/doc/123", "/quiz/group/123",
      "/exam-papers", "/exam-papers/123/paper", "/knowledge/doc/123",
      "/question-gen/doc/doc-1", "/doc-parse", "/doc-parse/doc-1",
    ]],
    ["graph", "图谱 · 断点", "沿着依赖链找前置断点", ["/study/graph", "/study/graph/node/123"]],
    ["practice", "刷题 · 复测", "先清错题还是专项突破？", ["/practice", "/practice/topic", "/errors", "/errors/123"]],
    ["notes", "笔记 · 提炼", "把摘录变成考场拿分点", ["/notes", "/notes/123"]],
    ["analytics", "学情 · 复盘", "一起看下一步提效重点", ["/analytics", "/analytics/report/123", "/training/targeted/report/123"]],
    ["workspace", "工作台 · 助手", "有什么学习流程想优化？", ["/plugins", "/settings", "/unknown", "/notes-for-something"]],
  ] as const)("returns stable %s suggestions", (key, badge, headline, paths) => {
    const first = getTinaSuggestions(paths[0])
    expect(first).toMatchObject({ key, badge, headline })
    expect(first.subtitle).toBeTruthy()
    expect(first.items).toHaveLength(3)
    expect(new Set(first.items.map(({ id }) => id)).size).toBe(3)
    for (const path of paths) expect(getTinaSuggestions(path)).toEqual(first)
  })

  it.each(["/notes", "/library/doc-1", "/study/graph"])("never uses calendar context at %s", (path) => {
    expect(getTinaSuggestions("/calendar", "学习排期", "page").badge).toBe("学习排期")
    expect(getTinaSuggestions(path, "学习排期")).toEqual(getTinaSuggestions(path))
    expect(getTinaSuggestions(path, "其他页面", "page")).toEqual(getTinaSuggestions(path))
  })

  it.each(["/quiz/doc/123", "/library/doc-1", "/graph", "/study/graph"])("uses document context at %s", (path) => {
    const plain = getTinaSuggestions(path)
    expect(getTinaSuggestions(path, "高等数学讲义")).toEqual(plain)
    const contextual = getTinaSuggestions(path, "  高等数学讲义  ", "document")
    expect(contextual.key).toBe(plain.key)
    expect(contextual.badge).toBe("高等数学讲义")
    expect(contextual.items.every(({ prompt }) => prompt.startsWith("当前资料：高等数学讲义。"))).toBe(true)
    expect(getTinaSuggestions(path, "  ", "document")).toEqual(plain)
    expect(getTinaSuggestions(path, "学习排期", "document").items[0].prompt).toMatch(/^当前资料：学习排期。/)
  })
})
