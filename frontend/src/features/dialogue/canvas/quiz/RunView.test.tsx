import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { MemoryRouter } from "react-router-dom"
import { beforeEach, describe, expect, it, vi } from "vitest"

import type { QuizResults, QuizSession } from "@/types"
import { RunView } from "./RunView"

const mocks = vi.hoisted(() => ({
  submitAnswer: vi.fn(),
  getResults: vi.fn(),
  gradeAll: vi.fn(),
  setProgress: vi.fn(),
}))

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>()
  return {
    ...actual,
    quizApi: {
      ...actual.quizApi,
      submitAnswer: mocks.submitAnswer,
      getResults: mocks.getResults,
      gradeAll: mocks.gradeAll,
      setProgress: mocks.setProgress,
      listQuestionNotes: vi.fn().mockResolvedValue({ notes: [] }),
      completeSession: vi.fn().mockResolvedValue({}),
    },
  }
})

function questionSession(mode: "instant" | "deferred"): QuizSession {
  return {
    id: "s1",
    status: "active",
    title: "测试会话",
    total_questions: 1,
    answered_count: 0,
    mode,
    questions: [
      {
        question_id: "q1",
        order_index: 0,
        stem: "1 + 1 = ?",
        question_type: "single_choice",
        options: [
          { key: "A", text: "2" },
          { key: "B", text: "3" },
        ],
      },
    ],
  }
}

function results(): QuizResults {
  return {
    session_id: "s1",
    status: "completed",
    total_questions: 1,
    correct_count: 1,
    wrong_count: 0,
    unknown_count: 0,
    items: [],
  }
}

function renderRun(mode: "instant" | "deferred") {
  const onFinished = vi.fn()
  const onToast = vi.fn()
  render(
    <MemoryRouter>
      <RunView
        session={questionSession(mode)}
        initialIndex={0}
        timeLimitSec={0}
        noAgent={false}
        onExit={vi.fn()}
        onFinished={onFinished}
        onToast={onToast}
        onAskTina={vi.fn()}
      />
    </MemoryRouter>,
  )
  return { onFinished, onToast }
}

describe("RunView", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.submitAnswer.mockResolvedValue({
      question_id: "q1",
      status: "correct",
      explanation: "1+1=2",
      answered_count: 1,
      total_questions: 1,
      session_status: "completed",
    })
    mocks.getResults.mockResolvedValue(results())
    mocks.gradeAll.mockResolvedValue({ graded: 1, total: 1 })
    mocks.setProgress.mockResolvedValue({})
  })

  it("即时模式：选答案 → 提交 → 显示反馈 → 查看结果", async () => {
    const { onFinished } = renderRun("instant")
    const option = await screen.findByRole("button", { name: /A\.\s*2/ })
    fireEvent.click(option)
    fireEvent.click(screen.getByRole("button", { name: /提交答案/ }))

    expect(await screen.findByText("回答正确")).toBeInTheDocument()
    expect(mocks.submitAnswer).toHaveBeenCalledWith(
      "s1",
      expect.objectContaining({ question_id: "q1", user_answer: "A", defer_grade: undefined }),
    )

    fireEvent.click(screen.getByRole("button", { name: /查看结果/ }))
    await waitFor(() => expect(onFinished).toHaveBeenCalledWith(results(), expect.anything()))
    expect(mocks.gradeAll).not.toHaveBeenCalled()
  })

  it("统一结算模式：提交时 defer_grade，最后一题结算后出结果", async () => {
    const { onFinished } = renderRun("deferred")
    const option = await screen.findByRole("button", { name: /A\.\s*2/ })
    fireEvent.click(option)
    fireEvent.click(screen.getByRole("button", { name: /提交答案/ }))

    expect(await screen.findByText(/答案已记录/)).toBeInTheDocument()
    expect(mocks.submitAnswer).toHaveBeenCalledWith(
      "s1",
      expect.objectContaining({ question_id: "q1", user_answer: "A", defer_grade: true }),
    )

    fireEvent.click(screen.getByRole("button", { name: /统一结算看结果/ }))
    await waitFor(() => expect(mocks.gradeAll).toHaveBeenCalledWith("s1"))
    await waitFor(() => expect(onFinished).toHaveBeenCalledWith(results(), expect.anything()))
  })
})
