import { describe, expect, it } from "vitest"

import {
  LEARNING_REPORT_ROUTE,
  formatReportTime,
  reportContent,
  reportExcerpt,
  reportIdOf,
} from "./useLearningReport"

describe("useLearningReport helpers", () => {
  it("exports canonical report route under /analytics/report", () => {
    expect(LEARNING_REPORT_ROUTE).toBe("/analytics/report")
  })

  it("resolves report id from report_id or id", () => {
    expect(reportIdOf({ id: "r1", report_id: "r2", title: "", content_md: "" })).toBe("r2")
    expect(reportIdOf({ id: "r1", title: "", content_md: "" })).toBe("r1")
    expect(reportIdOf(null)).toBeUndefined()
  })

  it("prefers backend summary in reportExcerpt and skips markdown headings/tables/lists when falling back", () => {
    expect(
      reportExcerpt({
        id: "r1",
        title: "报告",
        summary: "  **优先补齐** 中值定理前置断点  ",
        content_md: "# 标题\n\n正文段落",
      }),
    ).toBe("优先补齐 中值定理前置断点")

    expect(
      reportExcerpt({
        id: "r2",
        title: "报告",
        content_md: [
          "# 学习分析报告",
          "| 指标 | 数值 |",
          "| --- | --- |",
          "| 正确率 | 78% |",
          "- 列表项",
          "> 引用行",
          "这些 Tag 与《高等数学 18 讲》高度相关，建议优先补读文档并建立术语卡。",
        ].join("\n"),
      }),
    ).toBe("这些 Tag 与《高等数学 18 讲》高度相关，建议优先补读文档并建立术语卡。")
  })

  it("falls back to safe placeholder when report content is empty", () => {
    expect(reportContent({ id: "r1", title: "空报告", content_md: "   " })).toBe(
      "报告已生成，可开始针对训练。",
    )
    expect(formatReportTime(null)).toBe("—")
  })
})
