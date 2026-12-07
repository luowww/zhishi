import { describe, expect, it } from "vitest"

import { terminalErrorMessage } from "./UploadPage"

/**
 * 上传任务状态判定：只有 processing/pending/queued 算「还在处理」。
 *
 * 实测回归：扫描件上传后后端给 `blocked`（云端 OCR 超大小上限 / 当日页数用完），
 * 早期实现把它当「还在索引」，界面永远停在「正在索引 0/0」。
 */
describe("terminalErrorMessage", () => {
  it("blocked：必须带出后端给的原因（用户据此知道是 OCR 的问题）", () => {
    const reason = "扫描件（无文本层）（等待 OCR：云端 OCR 可用（文件超过大小上限 …））"
    expect(terminalErrorMessage({ status: "blocked", parse_reason: reason }, "blocked")).toBe(reason)
  })

  it("blocked 且没有任何原因：给一句可操作的兜底", () => {
    const msg = terminalErrorMessage({ status: "blocked" }, "blocked")
    expect(msg).toContain("OCR")
    expect(msg).toContain("MinerU")
  })

  it("failed 优先用 error_message", () => {
    expect(
      terminalErrorMessage({ status: "failed", error_message: "解析失败：文件损坏" }, "failed"),
    ).toBe("解析失败：文件损坏")
  })

  it("未知状态也要停下，不能当成还在索引", () => {
    const msg = terminalErrorMessage({ status: "weird" }, "weird")
    expect(msg).toBe("文档状态：weird")
  })

  it("处理中状态返回 null（继续轮询）", () => {
    for (const s of ["processing", "pending", "queued"]) {
      expect(terminalErrorMessage({ status: s }, s)).toBeNull()
    }
  })
})
