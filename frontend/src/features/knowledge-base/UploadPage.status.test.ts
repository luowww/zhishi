import { createElement } from "react"
import { fireEvent, render, screen } from "@testing-library/react"
import { MemoryRouter } from "react-router-dom"
import { describe, expect, it, vi } from "vitest"

import { terminalErrorMessage, UploadPage } from "./UploadPage"

const upload = vi.hoisted(() => vi.fn())

vi.mock("@/components/layout/AppShell", () => ({ AppShell: ({ children }: { children: React.ReactNode }) => children }))
vi.mock("@/lib/api", () => ({
  kbApi: { upload, getConfig: async () => ({}), listCollections: async () => ({ collections: [] }) },
  systemApi: { getPlugins: async () => ({ kinds: [] }) },
}))

describe("UploadPage 解析进度", () => {
  it("有上传任务后才显示队列，每个失败文件都保留原因", async () => {
    upload.mockRejectedValue(new Error("文件损坏"))
    render(createElement(MemoryRouter, null, createElement(UploadPage)))
    expect(screen.queryByText("导入进度")).toBeNull()
    fireEvent.drop(screen.getByRole("button", { name: /拖拽文件到这里/ }), {
      dataTransfer: { files: [new File(["data"], "one.txt"), new File(["data"], "two.txt")] },
    })

    expect(await screen.findAllByText("文件损坏")).toHaveLength(2)
    expect(screen.getByText("导入进度")).toBeInTheDocument()
    expect(screen.queryByText("已添加到资料")).toBeNull()
  })

  it("批次同时显示重复文件和失败文件的各自结果", async () => {
    upload.mockRejectedValueOnce(new Error("文件损坏"))
      .mockResolvedValueOnce({ status: "duplicate", batch_id: "existing", document_id: "doc-1" })
    render(createElement(MemoryRouter, null, createElement(UploadPage)))
    fireEvent.drop(screen.getByRole("button", { name: /拖拽文件到这里/ }), {
      dataTransfer: { files: [new File(["data"], "one.txt"), new File(["data"], "existing.txt")] },
    })

    expect(await screen.findByText("该文件已上传过，跳过")).toBeInTheDocument()
    expect(screen.getByText("文件损坏")).toBeInTheDocument()
  })
})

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
    expect(msg).toContain("扫描件")
    expect(msg).toContain("换小一点的 PDF")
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
