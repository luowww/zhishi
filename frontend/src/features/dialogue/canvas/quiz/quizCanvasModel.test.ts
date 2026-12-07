import { describe, expect, it } from "vitest"

import type { Question, QuizSession, QuizSessionSummary } from "@/types"
import {
  LAST_RUN_STORAGE_KEY,
  accuracyPercent,
  buildCreateSessionBody,
  buildSessionTitle,
  defaultWizardOptions,
  extractQuestions,
  filterQuestionsByTypes,
  formatSeconds,
  hasWizardProgress,
  mergeSessionSummaries,
  normalizeWizardOptions,
  orderQuestions,
  readLastRun,
  readWizardState,
  resumeIndex,
  sampleBalancedByBucket,
  selectQuestionsForSession,
  writeLastRun,
  writeWizardState,
  WIZARD_STORAGE_KEY,
} from "./quizCanvasModel"

function q(partial: Partial<Question> & { id: string }): Question {
  return {
    stem: "题干",
    question_type: "single_choice",
    ...partial,
  }
}

function fakeStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial))
  return {
    getItem(key: string) {
      return data.get(key) ?? null
    },
    setItem(key: string, value: string) {
      data.set(key, value)
    },
  }
}

describe("wizard options", () => {
  it("默认值：10 题、乱序、即时作答、不限时", () => {
    const options = defaultWizardOptions()
    expect(options).toEqual({
      docIds: [],
      mode: "instant",
      types: [],
      count: 10,
      order: "shuffle",
      noAgent: false,
      timeLimitSec: 0,
    })
    expect(hasWizardProgress(options)).toBe(false)
    expect(hasWizardProgress({ ...options, docIds: ["d1"] })).toBe(true)
  })

  it("normalize 会丢掉未知题型、去重、夹紧数量与限时", () => {
    const options = normalizeWizardOptions({
      docIds: [" d1 ", "d1", "", "d2"],
      mode: "deferred",
      types: ["fill_blank", "not_a_type", "material", "fill_blank"],
      count: 999,
      order: "desc",
      noAgent: true,
      timeLimitSec: -20,
    })
    expect(options.docIds).toEqual(["d1", "d2"])
    expect(options.mode).toBe("deferred")
    expect(options.types).toEqual(["fill_blank", "material"])
    expect(options.count).toBe(500)
    expect(options.order).toBe("desc")
    expect(options.noAgent).toBe(true)
    expect(options.timeLimitSec).toBe(0)
  })

  it("坏数据回退默认值", () => {
    expect(normalizeWizardOptions("oops")).toEqual(defaultWizardOptions())
    expect(normalizeWizardOptions(null)).toEqual(defaultWizardOptions())
  })
})

describe("题目筛选 / 排序 / 抽题", () => {
  const questions = [
    q({ id: "q1", difficulty: 3 }),
    q({ id: "q2", difficulty: 1 }),
    q({ id: "q3", difficulty: null }),
    q({ id: "q4", question_type: "fill_blank", difficulty: 2 }),
    q({ id: "q5", material_id: "m1", question_type: "single_choice", difficulty: 2 }),
  ]

  it("按 UI 题型桶过滤：材料题单独成桶", () => {
    expect(filterQuestionsByTypes(questions, []).map((item) => item.id)).toEqual([
      "q1",
      "q2",
      "q3",
      "q4",
      "q5",
    ])
    expect(filterQuestionsByTypes(questions, ["single_choice"]).map((item) => item.id)).toEqual([
      "q1",
      "q2",
      "q3",
    ])
    expect(filterQuestionsByTypes(questions, ["material"]).map((item) => item.id)).toEqual(["q5"])
    expect(filterQuestionsByTypes(questions, ["fill_blank", "material"]).map((item) => item.id)).toEqual([
      "q4",
      "q5",
    ])
  })

  it("难度升序 / 降序：未标注难度排最后，同难度保持原顺序", () => {
    expect(orderQuestions(questions, "asc").map((item) => item.id)).toEqual([
      "q2",
      "q4",
      "q5",
      "q1",
      "q3",
    ])
    expect(orderQuestions(questions, "desc").map((item) => item.id)).toEqual([
      "q1",
      "q4",
      "q5",
      "q2",
      "q3",
    ])
  })

  it("乱序返回同一组题、不修改原数组", () => {
    const input = [q({ id: "a", difficulty: 1 }), q({ id: "b", difficulty: 2 }), q({ id: "c", difficulty: 3 })]
    const before = input.map((item) => item.id)
    const shuffled = orderQuestions(input, "shuffle", () => 0)
    expect(input.map((item) => item.id)).toEqual(before)
    expect(shuffled.map((item) => item.id).sort()).toEqual(["a", "b", "c"])
    expect(shuffled.map((item) => item.id)).toEqual(["b", "c", "a"])
  })

  it("均衡抽题会跨题型轮转，数量不足时全出", () => {
    const pool = [
      q({ id: "s1" }),
      q({ id: "s2" }),
      q({ id: "s3" }),
      q({ id: "f1", question_type: "fill_blank" }),
      q({ id: "f2", question_type: "fill_blank" }),
    ]
    const picked = sampleBalancedByBucket(pool, 3, () => 0)
    expect(picked).toHaveLength(3)
    expect(new Set(picked.map((item) => item.question_type))).toEqual(
      new Set(["single_choice", "fill_blank"]),
    )
    expect(sampleBalancedByBucket(pool, 9).map((item) => item.id)).toEqual([
      "s1",
      "s2",
      "s3",
      "f1",
      "f2",
    ])
  })

  it("多本合并组题：去重、过滤、按选择的数量和排序输出 question_ids", () => {
    const pools = [
      { documentId: "d1", questions: [q({ id: "a", difficulty: 3 }), q({ id: "b", difficulty: 1 })] },
      {
        documentId: "d2",
        questions: [
          q({ id: "b", difficulty: 1 }),
          q({ id: "c", question_type: "fill_blank", difficulty: 2 }),
        ],
      },
    ]
    const selection = selectQuestionsForSession(pools, {
      ...defaultWizardOptions(),
      docIds: ["d1", "d2"],
      types: [],
      count: 0,
      order: "asc",
    })
    expect(selection).toEqual({ ids: ["b", "c", "a"], available: 3 })
  })

  it("单本带 document_id，多本不带；标题可读", () => {
    const base = { ...defaultWizardOptions(), count: 0 }
    const single = buildCreateSessionBody(
      { ...base, docIds: ["d1"] },
      ["q1", "q2"],
      { d1: "线性代数" },
    )
    expect(single).toMatchObject({
      document_id: "d1",
      question_ids: ["q1", "q2"],
      title: "线性代数",
      mode: "instant",
      resume: false,
    })

    const multi = buildCreateSessionBody(
      { ...base, docIds: ["d1", "d2"], mode: "deferred" },
      ["q1", "q2"],
      { d1: "线性代数", d2: "概率论" },
    )
    expect(multi.document_id).toBeUndefined()
    expect(multi.mode).toBe("deferred")
    expect(multi.title).toBe("多本混合：线性代数 + 概率论")
  })

  it("标题超长会截断", () => {
    const long = "很长的资料名".repeat(20)
    const title = buildSessionTitle(["d1"], { d1: long })
    expect(title.length).toBeLessThanOrEqual(60)
    expect(title.endsWith("…")).toBe(true)
  })
})

describe("会话恢复位置", () => {
  it("停在最后一道已答题之后；全答完时给出 allAnswered", () => {
    expect(resumeIndex([])).toEqual({ index: 0, allAnswered: false })
    expect(resumeIndex([{ answered: false }, { answered: false }])).toEqual({
      index: 0,
      allAnswered: false,
    })
    expect(
      resumeIndex([{ answered: true }, { answered: false }, { answered: false }]),
    ).toEqual({ index: 1, allAnswered: false })
    // 中间回看过旧题也不倒退：取最后一道已答题的位置
    expect(
      resumeIndex([{ answered: true }, { answered: false }, { answered: true }]),
    ).toEqual({ index: 2, allAnswered: true })
  })
})

describe("格式化 / 结果", () => {
  it("倒计时格式", () => {
    expect(formatSeconds(0)).toBe("0:00")
    expect(formatSeconds(9)).toBe("0:09")
    expect(formatSeconds(65)).toBe("1:05")
    expect(formatSeconds(-3)).toBe("0:00")
  })

  it("正确率按已答题计算，除零回 0", () => {
    expect(accuracyPercent(0, 0)).toBe(0)
    expect(accuracyPercent(3, 4)).toBe(75)
    expect(accuracyPercent(1, 3)).toBe(33)
  })
})

describe("localStorage 持久化", () => {
  it("向导状态可读可写", () => {
    const storage = fakeStorage()
    writeWizardState(storage, {
      step: 4,
      options: { ...defaultWizardOptions(), docIds: ["d1"], count: 20 },
    })
    const restored = readWizardState(storage)
    expect(restored.step).toBe(4)
    expect(restored.options.docIds).toEqual(["d1"])
    expect(restored.options.count).toBe(20)
  })

  it("JSON 坏了 / 版本字段缺失都回默认", () => {
    expect(readWizardState(fakeStorage({ [WIZARD_STORAGE_KEY]: "{bad" }))).toEqual({
      step: 1,
      options: defaultWizardOptions(),
    })
    expect(readWizardState(fakeStorage())).toEqual({
      step: 1,
      options: defaultWizardOptions(),
    })
  })

  it("上次会话 id + noAgent 可读可写", () => {
    const storage = fakeStorage()
    writeLastRun(storage, { sessionId: "s1", noAgent: true })
    expect(readLastRun(storage)).toEqual({ sessionId: "s1", noAgent: true })
    expect(readLastRun(fakeStorage({ [LAST_RUN_STORAGE_KEY]: "{}" }))).toBeNull()
  })
})

describe("会话列表合并 / 题目列表解析", () => {
  it("活跃会话与历史去重合并，按开始时间倒序", () => {
    const history: QuizSessionSummary[] = [
      {
        id: "old",
        status: "completed",
        total_questions: 10,
        answered_count: 10,
        started_at: "2026-01-01T00:00:00Z",
        document_name: "旧书",
      },
      {
        id: "same",
        status: "active",
        total_questions: 6,
        answered_count: 2,
        started_at: "2026-01-02T00:00:00Z",
      },
    ]
    const active: QuizSession[] = [
      {
        id: "same",
        status: "active",
        total_questions: 6,
        answered_count: 3,
        started_at: "2026-01-02T00:00:00Z",
        document_id: "d1",
        questions: [],
      },
      {
        id: "new",
        status: "active",
        total_questions: 5,
        answered_count: 1,
        started_at: "2026-01-03T00:00:00Z",
        document_id: "d2",
        questions: [],
      },
    ]
    const merged = mergeSessionSummaries(active, history)
    expect(merged.map((item) => item.id)).toEqual(["new", "same", "old"])
    expect(merged.find((item) => item.id === "same")?.answered_count).toBe(3)
  })

  it("题目列表兼容 questions / data / 裸数组", () => {
    const item = q({ id: "q1" })
    expect(extractQuestions({ questions: [item] })).toEqual([item])
    expect(extractQuestions({ data: [item] })).toEqual([item])
    expect(extractQuestions([item])).toEqual([item])
    expect(extractQuestions(null)).toEqual([])
  })
})
