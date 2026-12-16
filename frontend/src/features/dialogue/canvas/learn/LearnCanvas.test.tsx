import { MemoryRouter } from "react-router-dom"
/**
 * 学习画布的行为测试：默认资料网格排序 → 目录 → 大纲 → 让 Tina 讲 → 过关测试通过。
 *
 * 全部后端接口 mock，不发请求；重点验证契约里的交互链路与 localStorage 进度落盘。
 */

import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"

import type { DocLite } from "../types"
import { LearnCanvas } from "../LearnCanvas"

const mocks = vi.hoisted(() => ({
  getLearningPath: vi.fn(),
  planCreate: vi.fn(),
  planGet: vi.fn(),
  createSession: vi.fn(),
  submitAnswer: vi.fn(),
}))

vi.mock("@/features/exam-papers/examPaperApi", () => ({
  examPaperApi: { list: vi.fn().mockResolvedValue({ papers: [], total: 0 }) },
}))

vi.mock("@/lib/api", () => ({
  getApiBase: () => "http://localhost",
  getThumbnailUrl: (id: string) => `/api/v1/kb/documents/${id}/thumbnail`,
  kbApi: {
    getLearningPath: mocks.getLearningPath,
  },
  studyPlanApi: {
    create: mocks.planCreate,
    get: mocks.planGet,
  },
  quizApi: {
    createSession: mocks.createSession,
    submitAnswer: mocks.submitAnswer,
  },
}))

const onAskTina = vi.fn()
const onToast = vi.fn()
const onMaximize = vi.fn()

function renderCanvas(docs: DocLite[]) {
  return render(
    <MemoryRouter>
      <LearnCanvas
        docs={docs}
        docsAreDemo={false}
        onAskTina={onAskTina}
        full={false}
        onMaximize={onMaximize}
        onToast={onToast}
      />
    </MemoryRouter>,
  )
}

const DOC: DocLite = {
  id: "doc-1",
  name: "数据结构",
  type: "pdf",
  questionCount: 12,
  updatedAt: "2026-03-01T00:00:00Z",
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getLearningPath.mockResolvedValue({
    document_id: "doc-1",
    status: "generated",
    chapters: [
      { id: "ch-1", title: "第一章 数组", order: 1, key_points: ["数组定义", "随机访问"] },
    ],
  })
  mocks.planCreate.mockResolvedValue({
    id: "plan-1",
    document_id: "doc-1",
    chapter_id: "ch-1",
    status: "ready",
    model: "agent-selection",
    levels: [
      {
        index: 0,
        knowledge_point: { title: "数组定义", points: ["连续内存"] },
        question_ids: ["q1"],
        question_count: 1,
      },
    ],
  })
})

describe("LearnCanvas 资料网格", () => {
  it("大标题「学习」，资料按 updatedAt 降序", () => {
    renderCanvas([
      { id: "old", name: "旧书", updatedAt: "2026-01-01T00:00:00Z" },
      { id: "new", name: "新书", updatedAt: "2026-03-01T00:00:00Z" },
    ])
    expect(screen.getByRole("heading", { name: "学习" })).toBeInTheDocument()
    const cardNames = screen.getAllByText(/^(旧书|新书)$/).map((el) => el.textContent)
    expect(cardNames).toEqual(["新书", "旧书"])
  })

  it("没有资料时给空态卡片，而不是白屏", () => {
    renderCanvas([])
    expect(screen.getByText("还没有学习资料")).toBeInTheDocument()
  })
})

describe("LearnCanvas 目录 → 大纲 → 过关测试", () => {
  it("点资料读目录，开始学习后列计划关卡，点关问 Tina，答题全对标通过并落盘", async () => {
    mocks.createSession.mockResolvedValue({
      id: "qs-1",
      total_questions: 1,
      questions: [
        {
          question_id: "q1",
          order_index: 0,
          stem: "1+1=?",
          question_type: "single_choice",
          options: [
            { key: "A", text: "2" },
            { key: "B", text: "3" },
          ],
        },
      ],
    })
    mocks.submitAnswer.mockResolvedValue({
      question_id: "q1",
      status: "correct",
      answered_count: 1,
      total_questions: 1,
      session_status: "active",
    })

    const user = userEvent.setup()
    renderCanvas([DOC])

    // 资料卡片 → 目录页
    await user.click(screen.getByText("数据结构"))
    expect(mocks.getLearningPath).toHaveBeenCalledWith("doc-1")
    await user.click(await screen.findByText("第一章 数组"))
    expect(await screen.findByText("数组定义")).toBeInTheDocument()

    // 展开章节 → 开始学习 → studyPlanApi.create 拿关卡
    await user.click(screen.getByRole("button", { name: /开始学习/ }))
    await waitFor(() => expect(mocks.planCreate).toHaveBeenCalledWith("doc-1", "ch-1", false))
    expect(await screen.findByText("0/1 个小点完成 · 点小点问 Tina")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "测 1 题" })).toBeInTheDocument()

    // 点关卡 → 精确的 Tina 提问文案
    await user.click(screen.getByRole("button", { name: /^数组定义/ }))
    expect(onAskTina).toHaveBeenCalledWith(
      "教我这一关：数组定义（资料《数据结构》第1章）",
    )

    // 过关测试：抽题 → 选 A → 提交 → 判对 → 看结果
    await user.click(screen.getByRole("button", { name: "我记住了，测我" }))
    expect(mocks.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        document_id: "doc-1",
        question_ids: ["q1"],
        count: 1,
        resume: false,
      }),
    )
    expect(await screen.findByText("1+1=?")).toBeInTheDocument()
    await user.click(screen.getByText("A.").closest("button") as HTMLElement)
    await user.click(screen.getByRole("button", { name: "提交答案" }))
    expect(await screen.findByText("答对了")).toBeInTheDocument()
    expect(mocks.submitAnswer).toHaveBeenCalledWith(
      "qs-1",
      expect.objectContaining({ question_id: "q1", user_answer: "A" }),
    )
    await user.click(screen.getByRole("button", { name: /看结果/ }))
    expect(await screen.findByText("全部答对，本关通过")).toBeInTheDocument()

    // 通过进度写 localStorage（key 含 docId/chapterId）
    const raw = localStorage.getItem("zhishi.learn.chapter-progress:doc-1:ch-1")
    expect(raw).toContain('"passed":[0]')
    expect(onToast).toHaveBeenCalledWith("第 1 关全部答对，通过！", "success")
  })

  it("计划生成失败/章节没有 id 时降级用 keyPoints 列关卡", async () => {
    mocks.getLearningPath.mockResolvedValue({
      document_id: "doc-1",
      status: "generated",
      chapters: [{ title: "第一章 无 id", order: 1, key_points: ["要点甲", "要点乙"] }],
    })

    const user = userEvent.setup()
    renderCanvas([DOC])

    await user.click(screen.getByText("数据结构"))
    await user.click(await screen.findByText("第一章 无 id"))
    await user.click(screen.getByRole("button", { name: /开始学习/ }))

    expect(await screen.findByText("要点甲")).toBeInTheDocument()
    expect(screen.getByText("要点乙")).toBeInTheDocument()
    expect(screen.getByText(/没有章节 ID/)).toBeInTheDocument()
    expect(mocks.planCreate).not.toHaveBeenCalled()
  })
})
