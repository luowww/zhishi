import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { QuizCanvas } from "../QuizCanvas"

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>()
  return {
    ...actual,
    quizApi: {
      ...actual.quizApi,
      listActiveSessions: vi.fn().mockResolvedValue({ sessions: [] }),
      listSessionHistory: vi.fn().mockResolvedValue({ sessions: [] }),
      getSession: vi.fn(),
    },
    questionsApi: {
      ...actual.questionsApi,
      list: vi.fn().mockResolvedValue({ questions: [], total: 0 }),
    },
  }
})

function common(over: Partial<Parameters<typeof QuizCanvas>[0]> = {}) {
  return {
    docs: [],
    docsAreDemo: false,
    onAskTina: vi.fn(),
    full: false,
    onMaximize: vi.fn(),
    onToast: vi.fn(),
    onOpenMode: vi.fn(),
    ...over,
  }
}

describe("QuizCanvas", () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  it("landing 显示开始刷题 / 上次刷题空态，不白屏", async () => {
    render(<QuizCanvas {...common()} />)
    expect(await screen.findByText("刷题")).toBeInTheDocument()
    expect(screen.getByText("开始刷题")).toBeInTheDocument()
    await waitFor(() => expect(screen.getByText("还没有刷题记录")).toBeInTheDocument())
  })

  it("开始刷题进入向导；无资料时有空态而不是白屏", async () => {
    render(<QuizCanvas {...common()} />)
    await screen.findByText("刷题")
    fireEvent.click(screen.getByRole("button", { name: /开始刷题/ }))
    expect(await screen.findByText("选择资料")).toBeInTheDocument()
    expect(screen.getByText("还没有可刷的资料")).toBeInTheDocument()
  })

  it("放大按钮走 onMaximize(!full)", async () => {
    const onMaximize = vi.fn()
    render(<QuizCanvas {...common({ onMaximize })} />)
    await screen.findByText("刷题")
    fireEvent.click(screen.getByRole("button", { name: "放大到整页" }))
    expect(onMaximize).toHaveBeenCalledWith(true)
  })

  it("有资料时向导 Step1 可多选并进入 Step2", async () => {
    const docs = [
      { id: "d1", name: "线性代数", type: "pdf", questionCount: 12 },
      { id: "d2", name: "概率论", type: "pdf", questionCount: 8 },
    ]
    render(<QuizCanvas {...common({ docs })} />)
    await screen.findByText("刷题")
    fireEvent.click(screen.getByRole("button", { name: /开始刷题/ }))
    fireEvent.click(await screen.findByRole("button", { name: /线性代数/ }))
    fireEvent.click(screen.getByRole("button", { name: /概率论/ }))
    expect(screen.getByText("已选 2 本，多本会混着出题")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "下一步" }))
    expect(await screen.findByText("作答方式")).toBeInTheDocument()
    expect(screen.getByText("即时作答")).toBeInTheDocument()
    expect(screen.getByText("统一作答结算")).toBeInTheDocument()
  })
})
