import { createRef } from "react"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { MemoryRouter } from "react-router-dom"
import { describe, expect, it, vi } from "vitest"

import { DocsCanvas } from "../DocsCanvas"
import type { DocsCanvasHandle, DocLite } from "../types"

vi.mock("@/lib/api", () => ({
  kbApi: {
    getDocumentSegments: vi.fn().mockResolvedValue({
      segments: [
        { id: "s1", title: "开场", content: "数据结构是计算机的基础。" },
        { id: "s2", title: "数组", content: "数组支持 O(1) 随机访问，但插入很慢。" },
      ],
    }),
    getDocumentContent: vi.fn().mockResolvedValue({ content: "", warning: undefined }),
    upload: vi.fn().mockResolvedValue({ document_id: "new-doc", file_name: "新书.pdf" }),
  },
  notesApi: {
    listTips: vi.fn().mockResolvedValue({ notes: [], total: 0 }),
    saveTip: vi.fn().mockResolvedValue({
      id: "tip-1",
      title: "第 1 段 · 测试书",
      content_md: "我的理解",
      page_number: 1,
      created_at: "2026-01-01T00:00:00Z",
    }),
  },
  quizApi: {
    listSessionHistory: vi.fn().mockResolvedValue({ sessions: [] }),
    getResults: vi.fn().mockResolvedValue({ total_questions: 0 }),
    createSession: vi.fn().mockResolvedValue({ id: "qs-1" }),
  },
  studyPlanApi: {
    list: vi.fn().mockResolvedValue({ plans: [] }),
  },
}))

const DOC: DocLite = {
  id: "doc-1",
  name: "测试书",
  type: "pdf",
  status: "completed",
  questionCount: 12,
  wordCount: 12000,
}

function renderCanvas() {
  const ref = createRef<DocsCanvasHandle>()
  const onAskTina = vi.fn()
  const onToast = vi.fn()
  render(
    <MemoryRouter>
      <DocsCanvas
        ref={ref}
        docs={[DOC]}
        docsAreDemo={false}
        onAskTina={onAskTina}
        full={false}
        onMaximize={vi.fn()}
        onToast={onToast}
      />
    </MemoryRouter>,
  )
  return { ref, onAskTina, onToast }
}

describe("DocsCanvas 冒烟", () => {
  it("列表 → 详情 → 伴读 → 提问 / 存 tip / jumpTo / highlight", async () => {
    const { ref, onAskTina, onToast } = renderCanvas()

    expect(screen.getByText("我的资料")).toBeInTheDocument()
    fireEvent.click(screen.getAllByText("测试书")[0])

    await waitFor(() => expect(screen.getByText("伴读资料")).toBeInTheDocument())
    expect(screen.getByText("学习进度")).toBeInTheDocument()
    expect(screen.getByText("刷题情况")).toBeInTheDocument()

    fireEvent.click(screen.getByText("伴读资料"))
    await waitFor(() =>
      expect(screen.getByText("数据结构是计算机的基础。")).toBeInTheDocument(),
    )

    // 1-based jumpTo：第 2 段
    act(() => ref.current?.jumpTo(2))
    expect(screen.getByText("数组支持 O(1) 随机访问，但插入很慢。")).toBeInTheDocument()

    // highlight 自动定位到包含词的段
    act(() => ref.current?.highlight("随机访问"))
    await waitFor(() => {
      expect(document.querySelector("mark")?.textContent).toBe("随机访问")
      expect(document.body.textContent).toContain("数组支持 O(1) 随机访问，但插入很慢。")
    })

    // 问问 Tina：上下文里必须有资料名 + 第 2 段 + 摘要
    fireEvent.change(screen.getByLabelText("问问 Tina"), {
      target: { value: "为什么插入慢？" },
    })
    fireEvent.click(screen.getByText("发送"))
    expect(onAskTina).toHaveBeenCalledTimes(1)
    const prompt = String(onAskTina.mock.calls[0][0])
    expect(prompt).toContain("资料：《测试书》")
    expect(prompt).toContain("位置：第 2 段 / 共 2 段")
    expect(prompt).toContain("摘要：数组支持 O(1) 随机访问")
    expect(prompt).toContain("我的问题：为什么插入慢？")

    // 存 tip：选中后打开 composer 保存（notesApi.saveTip 成功 → success toast）
    fireEvent.click(screen.getByText("存 tip"))
    fireEvent.click(screen.getByText("保存 tip"))
    await waitFor(() => expect(onToast).toHaveBeenCalledWith("已存为 tip，并同步到笔记", "success"))
  })
})
