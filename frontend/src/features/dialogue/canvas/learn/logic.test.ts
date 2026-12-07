import { describe, expect, it } from "vitest"

import type { QuizSessionQuestion, StudyPlanLevel } from "@/types"
import type { DocLite } from "../types"
import {
  allAnswersCorrect,
  chapterProgressKey,
  errorText,
  isPlanPending,
  isPlanReady,
  levelsFromKeyPoints,
  levelsFromPlan,
  mapChapters,
  pickAnswerableQuestions,
  readChapterProgress,
  sortDocsByRecent,
  writeChapterProgress,
} from "./logic"

function doc(id: string, updatedAt?: string): DocLite {
  return { id, name: `资料 ${id}`, updatedAt }
}

function question(
  id: string,
  question_type: string,
  options?: Array<{ key: string; text: string }>,
): QuizSessionQuestion {
  return {
    question_id: id,
    order_index: 0,
    stem: `题干 ${id}`,
    question_type,
    options,
  }
}

function level(
  index: number,
  title: string,
  points: string[],
  extra?: Partial<StudyPlanLevel>,
): StudyPlanLevel {
  return {
    index,
    knowledge_point: { title, points },
    question_ids: [],
    ...extra,
  }
}

describe("sortDocsByRecent", () => {
  it("按 updatedAt 降序排", () => {
    const docs = [
      doc("a", "2026-01-01T00:00:00Z"),
      doc("b", "2026-03-01T00:00:00Z"),
      doc("c", "2026-02-01T00:00:00Z"),
    ]
    expect(sortDocsByRecent(docs).map((d) => d.id)).toEqual(["b", "c", "a"])
  })

  it("没有/非法 updatedAt 的排在最后，并保持原名单顺序", () => {
    const docs = [
      doc("no-date-1"),
      doc("dated", "2026-03-01T00:00:00Z"),
      doc("bad-date", "not-a-date"),
      doc("no-date-2"),
    ]
    expect(sortDocsByRecent(docs).map((d) => d.id)).toEqual([
      "dated",
      "no-date-1",
      "bad-date",
      "no-date-2",
    ])
  })

  it("空输入不炸", () => {
    expect(sortDocsByRecent(null)).toEqual([])
    expect(sortDocsByRecent([])).toEqual([])
  })
})

describe("mapChapters", () => {
  it("key_points 映射成 keyPoints，并保留真实 id", () => {
    const chapters = mapChapters([
      { id: "ch-1", title: "第一章", order: 1, key_points: [" 要点 A ", "", 3, "要点 B"] },
    ])
    expect(chapters).toHaveLength(1)
    expect(chapters[0]).toMatchObject({
      id: "ch-1",
      title: "第一章",
      order: 1,
      keyPoints: ["要点 A", "要点 B"],
      hasRealId: true,
    })
  })

  it("缺 id 时生成稳定占位 id，且标记为不可调后端", () => {
    const chapters = mapChapters([{ title: "", order: 4, key_points: [] }])
    expect(chapters[0].id).toBe("chapter-4-0")
    expect(chapters[0].title).toBe("第 1 章")
    expect(chapters[0].order).toBe(4)
    expect(chapters[0].hasRealId).toBe(false)
  })

  it("空/非法输入返回空数组", () => {
    expect(mapChapters(null)).toEqual([])
    expect(mapChapters(undefined)).toEqual([])
  })
})

describe("levelsFromPlan", () => {
  it("从 knowledge_point 取关卡标题与要点，题数优先 question_count", () => {
    const levels = levelsFromPlan({
      levels: [
        level(0, "极限的概念", ["定义", "性质"], { question_count: 2, question_ids: ["q1"] }),
        level(1, "", [], { question_ids: ["q2", "q3"] }),
      ],
    })
    expect(levels).toHaveLength(2)
    expect(levels[0]).toMatchObject({
      title: "极限的概念",
      points: ["定义", "性质"],
      questionCount: 2,
      source: "plan",
    })
    expect(levels[1].title).toBe("第 2 关")
    expect(levels[1].questionCount).toBe(2)
  })

  it("没有 levels 时返回空数组", () => {
    expect(levelsFromPlan(null)).toEqual([])
    expect(levelsFromPlan({ levels: [] })).toEqual([])
  })
})

describe("levelsFromKeyPoints", () => {
  it("每个 keyPoint 降级成一关", () => {
    const levels = levelsFromKeyPoints({ id: "ch-1", keyPoints: ["要点 A", "要点 B"] })
    expect(levels.map((l) => l.title)).toEqual(["要点 A", "要点 B"])
    expect(levels.every((l) => l.source === "keypoints" && l.questionCount === 0)).toBe(true)
  })

  it("没有 keyPoints 时兜底一关综合练习，避免大纲空白", () => {
    const levels = levelsFromKeyPoints({ id: "ch-1", keyPoints: [] })
    expect(levels).toHaveLength(1)
    expect(levels[0].title).toBe("本章综合练习")
  })
})

describe("计划状态判断", () => {
  it("pending/generating 视为生成中", () => {
    expect(isPlanPending({ status: "pending" })).toBe(true)
    expect(isPlanPending({ status: "generating" })).toBe(true)
    expect(isPlanPending({ status: "ready" })).toBe(false)
  })

  it("ready 且有 levels 才算就绪", () => {
    expect(isPlanReady({ status: "ready", levels: [{ index: 0 }] })).toBe(true)
    expect(isPlanReady({ status: "ready", levels: [] })).toBe(false)
    expect(isPlanReady({ status: "generating", levels: [{ index: 0 }] })).toBe(false)
  })
})

describe("本章进度 localStorage", () => {
  it("key 同时包含 docId 与 chapterId", () => {
    expect(chapterProgressKey("doc-1", "ch-2")).toBe(
      "zhishi.learn.chapter-progress:doc-1:ch-2",
    )
  })

  it("写入后能读回、去重并升序", () => {
    writeChapterProgress("doc-1", "ch-1", [2, 0, 2, -1, 1.5])
    expect(readChapterProgress("doc-1", "ch-1")).toEqual([0, 2])
  })

  it("不同章节互不影响", () => {
    writeChapterProgress("doc-1", "ch-1", [0])
    expect(readChapterProgress("doc-1", "ch-2")).toEqual([])
    expect(readChapterProgress("doc-2", "ch-1")).toEqual([])
  })

  it("坏数据当没进度", () => {
    localStorage.setItem(chapterProgressKey("doc-1", "ch-1"), "{not json")
    expect(readChapterProgress("doc-1", "ch-1")).toEqual([])
  })
})

describe("pickAnswerableQuestions", () => {
  it("保留有选项的单选、填空、简答、应用；丢弃无选项单选与多选", () => {
    const picked = pickAnswerableQuestions([
      question("q1", "single_choice", [{ key: "A", text: "1" }]),
      question("q2", "single_choice", []),
      question("q3", "fill_blank"),
      question("q4", "short_answer"),
      question("q5", "application"),
      question("q6", "multiple_choice", [{ key: "A", text: "1" }]),
      question("q7", ""),
    ])
    expect(picked.map((q) => q.question_id)).toEqual(["q1", "q3", "q4", "q5"])
  })

  it("非数组返回空", () => {
    expect(pickAnswerableQuestions(null)).toEqual([])
  })
})

describe("allAnswersCorrect", () => {
  it("题数对得上且全对才通过", () => {
    expect(allAnswersCorrect(["correct", "correct"], 2)).toBe(true)
    expect(allAnswersCorrect(["correct", "wrong"], 2)).toBe(false)
    expect(allAnswersCorrect(["correct"], 2)).toBe(false)
    expect(allAnswersCorrect([], 0)).toBe(false)
  })
})

describe("errorText", () => {
  it("压缩错误文案并截断", () => {
    expect(errorText(new Error(" boom "))).toBe("boom")
    expect(errorText("")).toBe("未知错误")
    expect(errorText("x".repeat(200))).toHaveLength(121)
  })
})
