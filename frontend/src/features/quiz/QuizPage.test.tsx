import { act, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { Link, MemoryRouter } from "react-router-dom"
import { beforeEach, expect, it, vi } from "vitest"
import { QuizPage } from "./QuizPage"

vi.mock("@/context/AuthContext", () => ({ useAuth: () => ({ authPhase: "need_login" }) }))
vi.mock("@/context/UIContext", () => ({ useUI: () => ({ aiRailSide: "right" }) }))
vi.mock("@/components/layout/AppShell", () => ({ AppShell: ({ children }: { children: React.ReactNode }) => children }))
vi.mock("@/features/tutor/TutorPanel", () => ({ TutorPanel: () => null }))
vi.mock("@/hooks/useKbDocuments", () => {
  const empty: never[] = []
  return { useKbDocuments: () => ({ collections: empty, documents: empty }) }
})
const api = vi.hoisted(() => ({
  getSession: vi.fn(),
  submitAnswer: vi.fn(),
  listQuestionNotes: vi.fn(),
  completeSession: vi.fn(),
  getResults: vi.fn(),
}))
vi.mock("@/lib/api", () => ({ quizApi: api, questionsApi: {} }))

function session(id: string) {
  return {
    id, status: "active", total_questions: 1, answered_count: 0,
    questions: [{ question_id: "shared", stem: `题目 ${id}`, question_type: "single_choice", options: [] }],
  }
}

function pending<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

beforeEach(() => {
  vi.resetAllMocks()
  api.getSession.mockImplementation(async (id: string) => session(id))
  api.listQuestionNotes.mockResolvedValue({ notes: [] })
})

it("同一页面切换 blank 参数和会话时更新空白模式，清除已展开的辅导", async () => {
  const user = userEvent.setup()
  render(<MemoryRouter initialEntries={["/quiz/session?session_id=first&blank=0"]}>
    <Link to="/quiz/session?session_id=first&blank=1">空白模式</Link>
    <Link to="/quiz/session?session_id=first&blank=0">普通模式</Link>
    <Link to="/quiz/session?session_id=second&blank=1">下一场</Link>
    <QuizPage />
  </MemoryRouter>)

  expect(await screen.findByRole("button", { name: "重做时隐藏历史作答", pressed: false })).toBeInTheDocument()
  await user.click(screen.getByRole("link", { name: "空白模式" }))
  await user.click(await screen.findByRole("button", { name: "展开历史辅导" }))
  expect(screen.queryByRole("button", { name: "展开历史辅导" })).toBeNull()
  await user.click(screen.getByRole("link", { name: "普通模式" }))
  expect(screen.getByRole("button", { name: "重做时隐藏历史作答", pressed: false })).toBeInTheDocument()
  await user.click(screen.getByRole("link", { name: "空白模式" }))
  await user.click(await screen.findByRole("button", { name: "展开历史辅导" }))
  await user.click(screen.getByRole("link", { name: "下一场" }))
  expect(await screen.findByText("题目 second")).toBeInTheDocument()
  expect(screen.getByRole("button", { name: "展开历史辅导" })).toBeInTheDocument()
})

it("切换会话立即隐藏旧题，旧答案返回时不会改写新会话或解锁新提交", async () => {
  const user = userEvent.setup()
  const secondLoad = pending<ReturnType<typeof session>>()
  const result = { question_id: "shared", status: "unknown", answered_count: 1, session_status: "completed" }
  const firstAnswer = pending<typeof result>()
  const secondAnswer = pending<typeof result>()
  api.getSession.mockImplementation(async (id: string) => id === "second" ? secondLoad.promise : session(id))
  api.submitAnswer.mockReturnValueOnce(firstAnswer.promise).mockReturnValueOnce(secondAnswer.promise)
  render(<MemoryRouter initialEntries={["/quiz/session?session_id=first"]}>
    <Link to="/quiz/session?session_id=second">下一场</Link>
    <QuizPage />
  </MemoryRouter>)

  await user.click(await screen.findByRole("button", { name: "我不会" }))
  expect(api.submitAnswer).toHaveBeenNthCalledWith(1, "first", expect.objectContaining({ status: "unknown" }))
  await user.click(screen.getByRole("link", { name: "下一场" }))
  expect(screen.getByRole("status")).toHaveTextContent("正在加载练习会话")
  expect(screen.queryByText("题目 first")).not.toBeInTheDocument()

  await act(async () => { secondLoad.resolve(session("second")) })
  await user.click(screen.getByRole("button", { name: "我不会" }))
  expect(api.submitAnswer).toHaveBeenNthCalledWith(2, "second", expect.objectContaining({ status: "unknown" }))
  await act(async () => { firstAnswer.resolve(result) })
  expect(screen.getByText("题目 second")).toBeInTheDocument()
  expect(screen.getByRole("button", { name: "我不会" })).toBeDisabled()
  await act(async () => { secondAnswer.resolve(result) })
  expect(screen.getByRole("button", { name: "下一题" })).toBeEnabled()
})

it("忽略旧会话的加载结果，显示当前会话的加载错误并支持重试", async () => {
  const user = userEvent.setup()
  const firstLoad = pending<ReturnType<typeof session>>()
  api.getSession.mockReturnValueOnce(firstLoad.promise).mockRejectedValueOnce(new Error("load failed"))
  render(<MemoryRouter initialEntries={["/quiz/session?session_id=first"]}>
    <Link to="/quiz/session?session_id=second">下一场</Link>
    <QuizPage />
  </MemoryRouter>)

  await user.click(screen.getByRole("link", { name: "下一场" }))
  expect(await screen.findByRole("alert")).toHaveTextContent("练习会话加载失败")
  expect(screen.getByRole("link", { name: "返回刷题" })).toHaveAttribute("href", "/practice")
  await act(async () => { firstLoad.resolve(session("first")) })
  expect(screen.getByRole("alert")).toBeInTheDocument()
  expect(screen.queryByText("题目 first")).not.toBeInTheDocument()
  await user.click(screen.getByRole("button", { name: "重试" }))
  expect(await screen.findByText("题目 second")).toBeInTheDocument()
  expect(screen.queryByRole("alert")).not.toBeInTheDocument()
})

it("会话结算后返回文档列表可退出旧会话", async () => {
  const user = userEvent.setup()
  api.completeSession.mockResolvedValue({})
  api.getResults.mockResolvedValue({ items: [] })
  render(<MemoryRouter initialEntries={["/quiz/session?session_id=first"]}><QuizPage /></MemoryRouter>)

  await user.click(await screen.findByRole("button", { name: "跳过" }))
  await user.click(await screen.findByRole("button", { name: "返回文档列表" }))
  expect(screen.getByRole("heading", { name: "题库页" })).toBeInTheDocument()
  expect(screen.queryByText("题目 first")).not.toBeInTheDocument()
})
