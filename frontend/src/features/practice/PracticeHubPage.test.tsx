import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { Link, MemoryRouter, useLocation } from "react-router-dom"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { PAGE_SYNC_EVENT } from "@/hooks/usePageSync"
import { PracticeHubPage } from "./PracticeHubPage"

const api = vi.hoisted(() => ({
  listSessionHistory: vi.fn(), listActiveSessions: vi.fn(), getResults: vi.fn(),
  getSession: vi.fn(), createSession: vi.fn(), getTagStats: vi.fn(), info: vi.fn(),
}))

vi.mock("@/components/layout/AppShell", () => ({ AppShell: ({ children }: { children: React.ReactNode }) => children }))
vi.mock("@/hooks/useKbDocuments", () => ({
  useKbDocuments: () => ({ collections: [], documents: [] }),
}))
vi.mock("@/features/exam-papers/examPaperApi", () => ({ examPaperApi: { list: async () => [] } }))
vi.mock("@/lib/api", () => ({
  quizApi: api,
  authApi: { zhixuStatus: async () => ({ logged_in: false }) },
  analyticsApi: { getTagStats: api.getTagStats, getStats: async () => null },
  studyPlanApi: { list: async () => ({ plans: [] }) },
  trainingApi: {},
}))
vi.mock("sonner", () => ({ toast: { info: api.info, success: vi.fn(), error: vi.fn() } }))

const original = { id: "old", title: "旧练习", status: "completed", answered_count: 4, total_questions: 4 }
const nextTag = "概率 & 统计"

function Location() {
  const { pathname, search } = useLocation()
  return <output aria-label="当前地址">{pathname}{search}</output>
}

function openPractice(url = "/practice?tab=errors") {
  render(<MemoryRouter initialEntries={[url]}>
    <PracticeHubPage />
    <Location />
    <Link to={`/practice?tab=weak&tag=${encodeURIComponent(nextTag)}`}>切换考点</Link>
  </MemoryRouter>)
  return userEvent.setup()
}

const retest = () => screen.getByRole("button", { name: /一键.*错题|一键错题复测/ })

describe("PracticeHubPage", () => {
  beforeEach(() => {
    vi.resetAllMocks()
    localStorage.removeItem("zhujian.blankRedo")
    api.listSessionHistory.mockResolvedValue({ sessions: [original] })
    api.listActiveSessions.mockResolvedValue({ sessions: [] })
    api.getTagStats.mockResolvedValue({ by_tag: [] })
    api.createSession.mockResolvedValue({ session_id: "new" })
    api.getResults.mockResolvedValue({ wrong_count: 1, partial_count: 1, unknown_count: 1, items: [
      { question_id: "wrong", status: "wrong" },
      { question_id: "partial", status: "partial" },
      { question_id: "unknown", status: "unknown" },
      { question_id: "boolean", is_correct: false },
      { question_id: "wrong", status: "wrong" },
      { question_id: "correct", status: "correct" },
    ] })
  })

  it("按输入的标签筛选专项练习", async () => {
    api.getTagStats.mockResolvedValue({ by_tag: [
      { tag: "条件概率", correct_count: 0, wrong_count: 2, unknown_count: 0 },
      { tag: "向量空间", correct_count: 0, wrong_count: 1, unknown_count: 0 },
    ] })
    const user = openPractice("/practice?tab=weak")
    await screen.findAllByText("条件概率")
    expect(screen.getAllByText("向量空间")).not.toHaveLength(0)
    await user.type(screen.getByRole("searchbox", { name: "搜索练习" }), "概率")
    expect(screen.getAllByText("条件概率")).not.toHaveLength(0)
    expect(screen.queryByText("向量空间")).toBeNull()
  })

  it("一键复测只用实际错题、部分正确和不会的题，且题号去重", async () => {
    const user = openPractice()
    await screen.findAllByText(original.title)
    await user.click(retest())
    await waitFor(() => expect(api.createSession).toHaveBeenCalledExactlyOnceWith({
      question_ids: ["wrong", "partial", "unknown", "boolean"], resume: false, count: 4, title: "错题空白二刷",
    }))
    expect(screen.getByLabelText("当前地址")).toHaveTextContent("/quiz/session?session_id=new&blank=1")
  })

  it("没有错题时提示用户且不创建会话", async () => {
    api.getResults.mockResolvedValue({ wrong_count: 0, items: [{ question_id: "correct", status: "correct" }] })
    const user = openPractice()
    await screen.findByText("暂无错题场次或复测记录。")
    await user.click(retest())
    expect(api.info).toHaveBeenCalledWith("太棒了，目前没有待复测的错题，先去做一组新题吧")
    expect(api.createSession).not.toHaveBeenCalled()
  })

  it("初扫最多查询最近八个已作答场次，一键复测复用缓存并最多加入十题", async () => {
    const sessions = Array.from({ length: 98 }, (_, i) => ({
      ...original, id: `s${i}`, title: `练习 ${i}`,
    }))
    api.listSessionHistory.mockResolvedValue({ sessions: [
      { ...original, id: "correct-retest", title: "错题复测全对" },
      { ...original, id: "empty-retest", title: "错题复测未答", answered_count: 0 },
      ...sessions,
    ] })
    api.getResults.mockImplementation(async (id: string) => id === "correct-retest"
      ? { wrong_count: 0, items: [] }
      : {
          wrong_count: 2,
          items: [{ question_id: `${id}a`, status: "wrong" }, { question_id: `${id}b`, status: "wrong" }],
        })
    const user = openPractice()
    await screen.findAllByText("练习 0")
    const scannedIds = ["correct-retest", "s0", "s1", "s2", "s3", "s4", "s5", "s6"]
    expect(api.getResults.mock.calls.map(([id]) => id)).toEqual(scannedIds)
    await user.click(retest())

    expect(api.getResults.mock.calls.map(([id]) => id)).toEqual(scannedIds)
    expect(api.createSession).toHaveBeenCalledExactlyOnceWith({
      question_ids: ["s0a", "s0b", "s1a", "s1b", "s2a", "s2b", "s3a", "s3b", "s4a", "s4b"],
      resume: false,
      count: 10,
      title: "错题空白二刷",
    })
  })

  it("回看原卷直接进入旧会话", async () => {
    const user = openPractice()
    const [review] = await screen.findAllByRole("link", { name: "回看原卷" })
    await user.click(review)
    expect(screen.getByLabelText("当前地址")).toHaveTextContent(/^\/quiz\/session\?session_id=old$/)
    expect(api.createSession).not.toHaveBeenCalled()
  })

  it("旧结果缺少逐题标记时，用原卷题号创建独立空白二刷", async () => {
    api.getResults.mockResolvedValue({ wrong_count: 1, items: [{ question_id: "one" }] })
    api.getSession.mockResolvedValue({ questions: [{ question_id: "one" }, { question_id: "two" }] })
    const user = openPractice()
    const [review] = await screen.findAllByRole("link", { name: "回看原卷" })
    const redo = within(review.parentElement!).getByRole("button", { name: "空白二刷" })
    await user.click(redo)
    await waitFor(() => expect(api.createSession).toHaveBeenCalledExactlyOnceWith({
      question_ids: ["one", "two"], resume: false, title: "旧练习 · 空白二刷",
    }))
    expect(screen.getByLabelText("当前地址")).toHaveTextContent("/quiz/session?session_id=new&blank=1")
  })

  it("空结果明细视为原卷全对，不回退到整卷题号", async () => {
    api.listSessionHistory.mockResolvedValue({ sessions: [{ ...original, title: "错题复测全对" }] })
    api.getResults.mockResolvedValue({ wrong_count: 0, items: [], question_ids: ["correct"] })
    const user = openPractice()
    const [redo] = await screen.findAllByRole("button", { name: "空白二刷" })
    await user.click(redo)
    expect(api.info).toHaveBeenCalledWith("太棒了，目前没有待复测的错题，先去做一组新题吧")
    expect(api.getSession).not.toHaveBeenCalled()
    expect(api.createSession).not.toHaveBeenCalled()
  })

  it("合并进行中接口和历史里的进行中会话，并按 ID 去重", async () => {
    const active = { ...original, status: "active" }
    api.listActiveSessions.mockResolvedValue({ sessions: [
      { ...active, id: "shared", title: "两处都有的练习" },
      ...Array.from({ length: 19 }, (_, i) => ({ ...active, id: `active-${i}`, title: `较早的练习 ${i}` })),
    ] })
    api.listSessionHistory.mockResolvedValue({ sessions: [
      { ...active, id: "shared", title: "两处都有的练习" },
      { ...active, id: "history-only", title: "超出续刷接口上限的练习" },
      ...Array.from({ length: 98 }, (_, i) => ({ ...original, id: `history-${i}` })),
    ] })
    const user = openPractice("/practice")
    await screen.findByText("21 项进行中")
    await user.click(screen.getByRole("button", { name: "展开全部进行中的练习" }))
    expect(await screen.findAllByRole("link", { name: /两处都有的练习.*继续作答/ })).toHaveLength(2)
    expect((await screen.findAllByRole("link", { name: /超出续刷接口上限的练习/ }))[0])
      .toHaveAttribute("href", "/quiz/session?session_id=history-only")
    expect((await screen.findAllByRole("link", { name: /较早的练习 18/ }))[0])
      .toHaveAttribute("href", "/quiz/session?session_id=active-18")
  })

  it("显示不在最近历史中的进行中会话，云同步后刷新", async () => {
    api.listActiveSessions.mockResolvedValueOnce({ sessions: [{ ...original, id: "active", title: "早期练习", status: "active" }] })
      .mockResolvedValueOnce({ sessions: [{ ...original, id: "synced", title: "云端练习", status: "active" }] })
    openPractice("/practice")
    expect((await screen.findAllByRole("link", { name: /早期练习/ }))[0]).toHaveAttribute("href", "/quiz/session?session_id=active")
    act(() => { window.dispatchEvent(new CustomEvent(PAGE_SYNC_EVENT, { detail: { tables: ["quiz_sessions"], pulled: 1 } })) })
    expect((await screen.findAllByRole("link", { name: /云端练习/ }))[0]).toHaveAttribute("href", "/quiz/session?session_id=synced")
    expect(api.listActiveSessions).toHaveBeenCalledTimes(2)
  })

  it("选中 URL 中的薄弱考点，地址变更后可直接开始该考点练习", async () => {
    api.getTagStats.mockResolvedValue({ by_tag: Array.from({ length: 11 }, (_, i) => ({
      tag: `知识点 ${i}`, correct_count: i, wrong_count: 1, unknown_count: 0,
    })) })
    const user = openPractice("/practice?tab=weak&tag=知识点%2010")
    const [target] = await screen.findAllByRole("button", { name: /知识点 10.*来自学情/ })
    expect(target).not.toHaveAttribute("aria-pressed")
    expect(target).toHaveClass("hover:bg-hover-soft")
    expect(target).not.toHaveClass("bg-sea-subtle")
    expect(within(target).getByText("知识点 10")).toHaveClass("font-semibold")
    expect(within(target).getByText("来自学情")).toHaveAttribute("data-slot", "badge")
    await user.click(screen.getByRole("link", { name: "切换考点" }))
    const [launch] = await screen.findAllByRole("button", { name: /概率 & 统计.*来自学情/ })
    await user.click(launch)
    expect(api.createSession).toHaveBeenCalledWith({ tags: [nextTag], count: 10, title: `${nextTag}专项练习` })
  })
})
