import { describe, expect, it } from "vitest"

import {
  formatUpdatedAt,
  planLevelText,
  planMetaLine,
  planSourceNotice,
  planStage,
  planTitle,
} from "./studyPlanDisplay"
import type { StudyPlanListItem } from "./types"

function plan(overrides: Partial<StudyPlanListItem> = {}): StudyPlanListItem {
  return {
    id: "plan1",
    document_id: "doc-1234567890",
    chapter_title: "第二章 数列",
    status: "ready",
    completed: false,
    progress: { current_level: 1, level_total: 4, status: "active", remaining: 2 },
    updated_at: "2024-05-01T10:00:00Z",
    ...overrides,
  }
}

describe("planTitle", () => {
  it("书名 · 章节名", () => {
    expect(planTitle(plan({ document_title: "高等数学" }))).toBe("高等数学 · 第二章 数列")
  })

  it("后端没给 document_title 时退回章节名", () => {
    expect(planTitle(plan())).toBe("第二章 数列")
    expect(planTitle(plan({ document_title: "  " }))).toBe("第二章 数列")
  })

  it("章节名也缺时用 document_id 前 8 位兜底", () => {
    expect(planTitle(plan({ chapter_title: null }))).toBe("资料 doc-1234")
    expect(planTitle(plan({ chapter_title: "", document_id: "" }))).toBe("未命名章节")
  })
})

describe("planLevelText", () => {
  it("current_level 是 0 基下标", () => {
    expect(planLevelText(plan())).toBe("第 2/4 关")
  })

  it("已完成的关卡显示总关数", () => {
    expect(planLevelText(plan({ completed: true }))).toBe("共 4 关")
  })

  it("关卡还没生成出来时这一段留空（不写流程黑话）", () => {
    expect(planLevelText(plan({ progress: null }))).toBe("")
    expect(planLevelText(plan({ progress: { level_total: 0 } }))).toBe("")
  })
})

describe("planStage", () => {
  it("状态归并成四种", () => {
    expect(planStage(plan())).toBe("active")
    expect(planStage(plan({ status: "generating" }))).toBe("generating")
    expect(planStage(plan({ status: "pending" }))).toBe("generating")
    expect(planStage(plan({ status: "failed" }))).toBe("failed")
    expect(planStage(plan({ completed: true }))).toBe("completed")
    expect(planStage(plan({ progress: { status: "completed" } }))).toBe("completed")
  })
})

describe("planMetaLine", () => {
  it("关卡 + 更新时间用 · 连起来", () => {
    const line = planMetaLine(plan({ updated_at: new Date(Date.now() - 3 * 3_600_000).toISOString() }))
    expect(line).toBe("第 2/4 关 · 3 小时前更新")
  })

  it("没有关卡进度时不留下孤零零的分隔符", () => {
    const line = planMetaLine(plan({ progress: null, updated_at: null }))
    expect(line).toBe("")
  })
})

describe("formatUpdatedAt", () => {
  it("坏数据不崩", () => {
    expect(formatUpdatedAt(null)).toBe("—")
    expect(formatUpdatedAt("not-a-date")).toBe("—")
  })

  it("按时间远近给不同粒度", () => {
    const now = Date.now()
    expect(formatUpdatedAt(new Date(now - 30_000).toISOString())).toBe("刚刚")
    expect(formatUpdatedAt(new Date(now - 5 * 60_000).toISOString())).toBe("5 分钟前")
    expect(formatUpdatedAt(new Date(now - 3 * 3_600_000).toISOString())).toBe("3 小时前")
  })
})

describe("planSourceNotice", () => {
  it("模型正常挑题的编排不打扰用户", () => {
    expect(planSourceNotice("agent-selection")).toBeNull()
    expect(planSourceNotice(null)).toBeNull()
    expect(planSourceNotice("  ")).toBeNull()
  })

  it("规则版兜底要说清后果（要点是拼的、没有详细说明）", () => {
    const notice = planSourceNotice("rule-based")
    expect(notice?.title).toBe("这份关卡是规则兜底排的")
    expect(notice?.detail).toContain("题目标签")
    expect(notice?.detail).toContain("没有逐条详细说明")
  })

  it("只写了关键点也算降级：题目不是按知识点挑的", () => {
    const notice = planSourceNotice("llm-keypoints")
    expect(notice?.title).toContain("标签规则")
    expect(notice?.detail).toContain("题目")
  })

  it("没见过的来源值原样说出来，别装作正常", () => {
    expect(planSourceNotice("hybrid-v2")?.detail).toContain("hybrid-v2")
  })
})
