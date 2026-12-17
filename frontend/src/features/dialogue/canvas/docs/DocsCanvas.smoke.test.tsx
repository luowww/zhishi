import { createRef } from "react"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { MemoryRouter } from "react-router-dom"
import { describe, expect, it, vi } from "vitest"

import { DocsCanvas } from "../DocsCanvas"
import type { DocsCanvasHandle, DocLite } from "../types"

vi.mock("@/lib/api", () => ({
  systemApi: { getPlugins: vi.fn().mockResolvedValue({ builtin: [], external: [] }) },
  kbApi: {
    getDocumentPages: vi.fn().mockResolvedValue({
      document_id: "doc-1",
      document_name: "测试书",
      total_pages: 2,
      has_page_markers: true,
      preview_mode: "markdown",
      pages: [
        { page_number: 1, title: "封面", preview: "数据结构是计算机的基础。" },
        { page_number: 2, title: "数组", preview: "数组支持 O(1) 随机访问，但插入很慢。" },
      ],
    }),
    getDocumentContent: vi.fn().mockResolvedValue({
      doc_id: "doc-1",
      content: "",
      file_type: "md",
      preview_mode: "markdown",
    }),
    getDocumentPage: vi.fn().mockImplementation((_docId: string, page: number) =>
      Promise.resolve({
        page_number: page,
        title: page === 1 ? "封面" : "数组",
        content:
          page === 1
            ? "数据结构是计算机的基础。"
            : "数组支持 O(1) 随机访问，但插入很慢。",
      }),
    ),
    upload: vi.fn().mockResolvedValue({ document_id: "new-doc", file_name: "新书.pdf" }),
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
  type: "md",
  status: "completed",
  questionCount: 12,
  wordCount: 12000,
}

function renderCanvas() {
  const ref = createRef<DocsCanvasHandle>()
  const onAskTina = vi.fn()
  const onToast = vi.fn()
  const onReadingContext = vi.fn()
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
        onReadingContext={onReadingContext}
      />
    </MemoryRouter>,
  )
  return { ref, onAskTina, onToast, onReadingContext }
}

describe("DocsCanvas 冒烟", () => {
  it("列表 → 详情 → 一页一页读 → jumpTo / highlight；阅读页不再重复问 Tina / Tip", async () => {
    const { ref, onToast, onReadingContext } = renderCanvas()

    expect(screen.getByText("我的资料")).toBeInTheDocument()
    fireEvent.click(screen.getAllByText("测试书")[0])

    await waitFor(() => expect(screen.getByText("伴读资料")).toBeInTheDocument())
    expect(screen.getByText("学习进度")).toBeInTheDocument()
    expect(screen.getByText("刷题情况")).toBeInTheDocument()

    fireEvent.click(screen.getByText("伴读资料"))
    await waitFor(() => expect(screen.getByText("数据结构是计算机的基础。")).toBeInTheDocument())
    expect(screen.queryByText("问问 Tina")).not.toBeInTheDocument()
    expect(screen.queryByText("Tip 记录")).not.toBeInTheDocument()
    expect(screen.getByText("1 / 2")).toBeInTheDocument()

    await waitFor(() => expect(onReadingContext).toHaveBeenCalled())
    const context = onReadingContext.mock.calls.at(-1)?.[0]
    expect(context?.docName).toBe("测试书")
    expect(context?.page).toBe(1)

    act(() => ref.current?.jumpTo(2))
    await waitFor(() => expect(screen.getByText("数组支持 O(1) 随机访问，但插入很慢。")).toBeInTheDocument())
    expect(screen.getByText("2 / 2")).toBeInTheDocument()

    act(() => ref.current?.highlight("随机访问"))
    await waitFor(() => {
      expect(document.querySelector("mark")?.textContent).toBe("随机访问")
      expect(onToast).not.toHaveBeenCalledWith("本资料没有找到「随机访问」", "info")
    })
  })
})
