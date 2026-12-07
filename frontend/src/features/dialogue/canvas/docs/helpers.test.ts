import { describe, expect, it } from "vitest"

import {
  LOCAL_TIPS_PREFIX,
  READER_INDEX_PREFIX,
  appendLocalTip,
  buildReaderPrompt,
  chunkTextToSegments,
  clampSegmentIndex,
  computeQuizSummary,
  computeStudyProgress,
  findSegmentIndexWithWord,
  formatWordCount,
  latestSessionForDoc,
  mergeTips,
  readLocalTips,
  readStoredReaderIndex,
  splitHighlight,
  writeStoredReaderIndex,
  type ReaderSegment,
  type ReaderTip,
} from "./helpers"

const SEGMENTS: ReaderSegment[] = [
  { id: "s1", title: "开场", content: "数据结构是计算机的基础。" },
  { id: "s2", title: "数组", content: "数组支持 O(1) 随机访问，但插入很慢。" },
]

function tip(id: string, synced: boolean): ReaderTip {
  return { id, page: 2, content: `内容 ${id}`, synced }
}

describe("clampSegmentIndex", () => {
  it("把越界/负数/小数夹到合法段号", () => {
    expect(clampSegmentIndex(-3, 5)).toBe(0)
    expect(clampSegmentIndex(99, 5)).toBe(4)
    expect(clampSegmentIndex(2.8, 5)).toBe(2)
  })

  it("空资料统一返回 0", () => {
    expect(clampSegmentIndex(3, 0)).toBe(0)
    expect(clampSegmentIndex(Number.NaN, 4)).toBe(0)
  })
})

describe("buildReaderPrompt", () => {
  it("包含资料名、第几段、总段数、正文摘要", () => {
    const prompt = buildReaderPrompt({
      docName: "数据结构与算法",
      index: 1,
      total: 8,
      segmentTitle: "数组",
      content: "数组支持 O(1) 随机访问，但插入很慢。\n\n扩容需要拷贝。",
      question: "为什么插入慢？",
    })
    expect(prompt).toContain("【伴读上下文】")
    expect(prompt).toContain("资料：《数据结构与算法》")
    expect(prompt).toContain("位置：第 2 段 / 共 8 段 · 数组")
    expect(prompt).toContain("摘要：数组支持 O(1) 随机访问，但插入很慢。 扩容需要拷贝。")
    expect(prompt).toContain("我的问题：为什么插入慢？")
    expect(prompt).not.toContain("选中：")
  })

  it("带划选片段时追加「选中」行；超长正文只留摘要", () => {
    const prompt = buildReaderPrompt({
      docName: "长书",
      index: 0,
      total: 3,
      content: "甲".repeat(400),
      selection: "乙".repeat(200),
      question: "讲讲",
    })
    expect(prompt).toContain("选中：")
    const excerptLine = prompt.split("\n").find((line) => line.startsWith("摘要："))
    expect(excerptLine).toBeDefined()
    expect((excerptLine as string).length).toBeLessThanOrEqual(150)
  })

  it("空问题回落到默认提问，空资料名有兜底", () => {
    const prompt = buildReaderPrompt({
      docName: "",
      index: 99,
      total: 0,
      content: "",
      question: "   ",
    })
    expect(prompt).toContain("资料：《未命名资料》")
    expect(prompt).toContain("位置：第 1 段 / 共 1 段")
    expect(prompt).toContain("摘要：（这一段没有正文）")
    expect(prompt).toContain("我的问题：请讲讲这一段。")
  })
})

describe("splitHighlight", () => {
  it("无关键词时整段不命中", () => {
    expect(splitHighlight("你好世界", "")).toEqual([{ text: "你好世界", hit: false }])
  })

  it("大小写不敏感切分，并保留原文大小写", () => {
    expect(splitHighlight("Array 和 array 都是数组", "ARRAY")).toEqual([
      { text: "Array", hit: true },
      { text: " 和 ", hit: false },
      { text: "array", hit: true },
      { text: " 都是数组", hit: false },
    ])
  })

  it("关键词在开头/结尾也正确", () => {
    expect(splitHighlight("数组数组", "数组")).toEqual([
      { text: "数组", hit: true },
      { text: "数组", hit: true },
    ])
  })
})

describe("findSegmentIndexWithWord", () => {
  it("找到包含关键词的段；空词返回 -1", () => {
    expect(findSegmentIndexWithWord(SEGMENTS, "O(1)")).toBe(1)
    expect(findSegmentIndexWithWord(SEGMENTS, "不存在的词")).toBe(-1)
    expect(findSegmentIndexWithWord(SEGMENTS, "  ")).toBe(-1)
  })
})

describe("chunkTextToSegments", () => {
  it("按空行段落合并成虚拟段", () => {
    const segments = chunkTextToSegments("第一段\n\n第二段\n\n第三段", 1000)
    expect(segments).toHaveLength(1)
    expect(segments[0].content).toContain("第一段\n\n第二段\n\n第三段")
  })

  it("段落超长时按上限切开且不丢内容", () => {
    const segments = chunkTextToSegments("甲".repeat(250), 100)
    expect(segments.length).toBe(3)
    expect(segments.map((s) => s.content.length)).toEqual([100, 100, 50])
    expect(segments.map((s) => s.content).join("")).toBe("甲".repeat(250))
  })

  it("空正文返回空数组", () => {
    expect(chunkTextToSegments("   \n\n ")).toEqual([])
  })
})

describe("tip 本地兜底存储", () => {
  it("追加去重、读取时永远标记未同步", () => {
    const first = appendLocalTip("doc-1", tip("t1", true))
    expect(first).toHaveLength(1)
    const second = appendLocalTip("doc-1", tip("t2", true))
    expect(second.map((t) => t.id)).toEqual(["t2", "t1"])
    expect(second.every((t) => t.synced === false)).toBe(true)
    expect(readLocalTips("doc-1")).toHaveLength(2)
  })

  it("不同资料互不干扰；坏 JSON 回退空数组", () => {
    appendLocalTip("doc-2", tip("t3", false))
    expect(readLocalTips("doc-1")).toEqual([])
    localStorage.setItem(`${LOCAL_TIPS_PREFIX}doc-3`, "{not-json")
    expect(readLocalTips("doc-3")).toEqual([])
  })

  it("mergeTips 本地优先且按 id 去重", () => {
    const merged = mergeTips([tip("t1", false), tip("t2", false)], [tip("t2", true), tip("t3", true)])
    expect(merged.map((t) => t.id)).toEqual(["t1", "t2", "t3"])
    expect(merged[1].synced).toBe(true)
  })
})

describe("阅读位置记忆", () => {
  it("写入后可读回；非法值返回 null", () => {
    writeStoredReaderIndex("doc-9", 4)
    expect(readStoredReaderIndex("doc-9")).toBe(4)
    localStorage.setItem(`${READER_INDEX_PREFIX}doc-9`, "oops")
    expect(readStoredReaderIndex("doc-9")).toBeNull()
    expect(readStoredReaderIndex("")).toBeNull()
  })
})

describe("computeStudyProgress", () => {
  it("按计划完成比例算百分比并取最近更新时间", () => {
    const progress = computeStudyProgress([
      { completed: true, updated_at: "2026-01-01T00:00:00Z" },
      { completed: false, progress: { status: "completed" }, updated_at: "2026-02-01T00:00:00Z" },
      { completed: false, updated_at: "2026-03-01T00:00:00Z" },
      { status: "generating" },
    ])
    expect(progress).toEqual({
      completed: 2,
      total: 4,
      ratio: 50,
      lastUpdated: "2026-03-01T00:00:00Z",
    })
  })

  it("没有计划时是 0", () => {
    expect(computeStudyProgress([])).toEqual({
      completed: 0,
      total: 0,
      ratio: 0,
      lastUpdated: null,
    })
  })
})

describe("computeQuizSummary", () => {
  const sessions = [
    { id: "a", document_id: "doc-1", total_questions: 10, answered_count: 10, started_at: "2026-01-01T00:00:00Z" },
    { id: "b", document_id: "doc-1", total_questions: 20, answered_count: 5, finished_at: "2026-03-01T00:00:00Z" },
    { id: "c", document_id: "doc-2", total_questions: 30, answered_count: 30 },
  ]

  it("按文档过滤并选最近一场", () => {
    expect(latestSessionForDoc(sessions, "doc-1")?.id).toBe("b")
    expect(latestSessionForDoc(sessions, "doc-x")).toBeNull()
  })

  it("有判题结果时算正确率，否则为 null", () => {
    const summary = computeQuizSummary(sessions, "doc-1", { correct_count: 7, wrong_count: 3 })
    expect(summary).toMatchObject({
      sessionCount: 2,
      latestSessionId: "b",
      latestAnswered: 5,
      latestTotal: 20,
      accuracy: 70,
      correct: 7,
      wrong: 3,
    })

    const withoutResults = computeQuizSummary(sessions, "doc-1", null)
    expect(withoutResults.accuracy).toBeNull()
    expect(withoutResults.sessionCount).toBe(2)
  })
})

describe("formatWordCount", () => {
  it("按万/字格式化，缺值有兜底", () => {
    expect(formatWordCount(undefined)).toBe("字数未知")
    expect(formatWordCount(860)).toBe("860 字")
    expect(formatWordCount(15_000)).toBe("1.5 万字")
    expect(formatWordCount(120_000)).toBe("12 万字")
  })
})
