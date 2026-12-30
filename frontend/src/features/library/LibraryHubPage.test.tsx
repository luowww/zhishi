import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { PropsWithChildren } from "react"
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { addPendingUpload, listPendingUploads } from "@/features/knowledge-base/pendingUploads"
import { LibraryHubPage } from "./LibraryHubPage"

const api = vi.hoisted(() => ({
  listCollections: vi.fn(),
  listDocuments: vi.fn(),
  listGroups: vi.fn(),
  createGroup: vi.fn(),
  deleteDocument: vi.fn(),
  reparseDocument: vi.fn(),
  listPapers: vi.fn(),
  listPlans: vi.fn(),
  listJobs: vi.fn(),
  listSessions: vi.fn(),
  storageItems: vi.fn(),
  getStats: vi.fn(),
  usePageSync: vi.fn(),
  publicCatalog: vi.fn(),
  publicInstall: vi.fn(),
  getJob: vi.fn(),
}))

vi.mock("@/components/layout/AppShell", () => ({
  AppShell: ({ children }: PropsWithChildren) => <main>{children}</main>,
}))
vi.mock("@/hooks/usePageSync", () => ({
  usePageSync: api.usePageSync,
  onPageSynced: (handler: (detail: { tables: string[] }) => void) => {
    const listener = (event: Event) => handler((event as CustomEvent).detail)
    window.addEventListener("library-test-synced", listener)
    return () => window.removeEventListener("library-test-synced", listener)
  },
}))
vi.mock("@/lib/api", () => ({
  kbApi: {
    listCollections: api.listCollections,
    listDocuments: api.listDocuments,
    listGroups: api.listGroups,
    createGroup: api.createGroup,
    deleteDocument: api.deleteDocument,
    reparseDocument: api.reparseDocument,
    getJob: api.getJob,
  },
  publicLibraryApi: {
    catalog: api.publicCatalog,
    install: api.publicInstall,
  },
  studyPlanApi: { list: api.listPlans },
  questionsApi: { listJobs: api.listJobs },
  quizApi: { listActiveSessions: api.listSessions },
  storageApi: { items: api.storageItems },
  analyticsApi: { getStats: api.getStats },
}))
vi.mock("@/features/exam-papers/examPaperApi", () => ({
  examPaperApi: { list: api.listPapers },
}))

const mainCollection = { id: "study", name: "主学习区", zone: "study", is_default: true }
const book = { id: "book", name: "概率讲义", status: "indexed", zone: "study" }
const group = { id: "group/a", name: "概率资料组", doc_count: 2 }

function Destination() {
  const location = useLocation()
  return <output aria-label="目标地址">{location.pathname}{location.search}</output>
}

function renderLibrary(path = "/library") {
  const user = userEvent.setup()
  render(
    <MemoryRouter initialEntries={[path]} future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <Routes>
        <Route path="/library" element={<LibraryHubPage />} />
        <Route path="*" element={<Destination />} />
      </Routes>
    </MemoryRouter>,
  )
  return user
}

async function moreButton(name: string, surface: "dialog" | "menu") {
  const buttons = await screen.findAllByRole("button", { name: `更多操作：${name}` })
  const trigger = buttons.find((button) => button.getAttribute("aria-haspopup") === surface)
  expect(trigger).toBeDefined()
  return trigger!
}

describe("LibraryHubPage", () => {
  beforeEach(() => {
    vi.resetAllMocks()
    api.listCollections.mockResolvedValue({ collections: [mainCollection] })
    api.listDocuments.mockResolvedValue({ documents: [book] })
    api.listGroups.mockResolvedValue({ groups: [] })
    api.listPapers.mockResolvedValue({ papers: [] })
    api.listPlans.mockResolvedValue({ plans: [] })
    api.listJobs.mockResolvedValue({ jobs: [] })
    api.listSessions.mockResolvedValue({ sessions: [] })
    api.storageItems.mockResolvedValue({ items: [] })
    api.getStats.mockResolvedValue({ document_progress: [] })
    api.deleteDocument.mockResolvedValue({})
    api.reparseDocument.mockResolvedValue({})
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  it("switches study collections, scopes groups and ungrouped books, and creates a group in the selected collection", async () => {
    api.listCollections.mockResolvedValue({
      collections: [
        mainCollection,
        { id: "secondary", name: "第二学习区", zone: "study" },
        { id: "life", name: "生活区", zone: "life" },
      ],
    })
    api.listDocuments.mockImplementation(async (_page, _limit, collectionId) => ({
      documents: collectionId === "secondary" ? [{ ...book, id: "secondary-book", name: "线性代数" }] : [book],
    }))
    api.listGroups.mockImplementation(async (collectionId) => ({
      groups: collectionId === "secondary" ? [{ ...group, name: "第二组" }] : [group],
    }))
    api.createGroup.mockResolvedValue({ ...group, id: "new/group" })

    const user = renderLibrary()
    expect(await screen.findByRole("link", { name: /概率资料组/ })).toHaveAttribute("href", "/quiz/group/group%2Fa")
    expect(screen.queryByRole("button", { name: "生活区" })).not.toBeInTheDocument()

    const secondCollection = screen.getByRole("button", { name: "第二学习区" })
    expect(secondCollection).toHaveClass("min-h-[44px]")
    await user.click(secondCollection)
    expect(await screen.findByRole("link", { name: /第二组/ })).toBeInTheDocument()
    expect(await screen.findByRole("link", { name: "去刷题" })).toHaveAttribute("href", "/quiz/doc/secondary-book")
    expect(screen.queryByRole("link", { name: /概率资料组/ })).not.toBeInTheDocument()
    expect(api.listGroups).toHaveBeenLastCalledWith("secondary")
    expect(api.listDocuments).toHaveBeenLastCalledWith(1, 50, "secondary", { ungroupedOnly: true, zone: undefined })

    await user.click(screen.getByRole("button", { name: "新建资料组" }))
    const dialog = await screen.findByRole("dialog", { name: "新建资料组" })
    expect(dialog).toHaveClass("bg-surface-elevated", "shadow-float")
    await user.type(within(dialog).getByRole("textbox", { name: "资料组名称" }), "  线代资料  {Enter}")
    expect(await screen.findByLabelText("目标地址")).toHaveTextContent("/quiz/group/new%2Fgroup")
    expect(api.createGroup).toHaveBeenCalledExactlyOnceWith({ name: "线代资料", collection_id: "secondary" })
  })

  it("uses document_id for a legacy exam paper and deletes it only after confirmation", async () => {
    api.listDocuments.mockResolvedValue({ documents: [book, { ...book, id: "legacy", name: "英语卷.pdf" }] })
    api.listPapers.mockResolvedValue({
      papers: [{ id: "paper-record", document_id: "legacy", title: "英语真题", document_name: "英语卷.pdf" }],
    })
    api.deleteDocument.mockRejectedValueOnce(new Error("删除暂时失败")).mockResolvedValueOnce({})
    const user = renderLibrary()
    expect(await screen.findByRole("link", { name: "开始作答" })).toHaveAttribute("href", "/exam-papers/legacy")

    await user.click(screen.getByRole("button", { name: "教材讲义" }))
    expect(screen.queryByRole("link", { name: "开始作答" })).not.toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "真题试卷" }))
    expect(screen.queryByRole("link", { name: "去刷题" })).not.toBeInTheDocument()

    const trigger = await moreButton("英语真题", "menu")
    trigger.focus()
    await user.keyboard("{Enter}")
    await user.click(await screen.findByRole("menuitem", { name: "删除" }))
    const dialog = await screen.findByRole("alertdialog", { name: "确认删除资料？" })
    expect(api.deleteDocument).not.toHaveBeenCalled()

    await user.click(within(dialog).getByRole("button", { name: "删除" }))
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("删除暂时失败")
    await user.click(within(dialog).getByRole("button", { name: "删除" }))
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument())
    expect(api.deleteDocument.mock.calls).toEqual([["legacy"], ["legacy"]])
    expect(screen.queryByRole("link", { name: "开始作答" })).not.toBeInTheDocument()
  })

  it("retains grouped exam papers in the paper view and excludes life-zone records", async () => {
    api.listPapers.mockResolvedValue({
      papers: [
        { id: "paper-1", document_id: "grouped-paper", title: "组内真题" },
        { id: "paper-2", document_id: "private-paper", title: "生活区试卷" },
      ],
    })
    api.listDocuments.mockImplementation(async (_page, _limit, _collectionId, options) => ({
      documents: options.ungroupedOnly ? [book] : [
        { ...book, id: "grouped-paper", name: "组内试卷.pdf", group_id: group.id },
        { ...book, id: "private-paper", name: "生活区试卷.pdf", zone: "life" },
      ],
    }))
    renderLibrary("/library?tab=papers")

    expect(await screen.findByRole("link", { name: "开始作答" })).toHaveAttribute("href", "/exam-papers/grouped-paper")
    expect(screen.queryByRole("link", { name: /生活区试卷/ })).not.toBeInTheDocument()
  })

  it("opens the mobile sheet and sends normal or forced OCR from the same reparse dialog", async () => {
    const user = renderLibrary("/library?focus=search")
    expect(screen.getByRole("searchbox", { name: "搜索资料" })).toHaveFocus()
    expect(screen.getByRole("link", { name: "章节导图" })).toHaveAttribute("href", "/study/graph")
    expect(screen.getByRole("link", { name: "导入资料" })).toHaveClass("min-h-[44px]", "min-w-[44px]")
    const search = screen.getByRole("searchbox", { name: "搜索资料" })
    await user.type(search, "不存在")
    expect(screen.getByText("没有找到匹配的资料")).toBeInTheDocument()
    await user.clear(search)

    const trigger = await moreButton(book.name, "dialog")
    expect(trigger).toHaveClass("min-h-[44px]", "min-w-[44px]")
    await user.click(trigger)
    const sheet = within(await screen.findByRole("dialog", { name: book.name }))
    expect(sheet.getByRole("link", { name: "打开工作台" })).toHaveAttribute("href", "/study/workspace/book")
    expect(sheet.getByRole("link", { name: "伴读" })).toHaveAttribute("href", "/companion/doc/book")
    expect(sheet.getByRole("link", { name: "章节导图" })).toHaveAttribute("href", "/study/graph?doc=book")
    expect(sheet.getByRole("link", { name: "去刷题" })).toHaveAttribute("href", "/quiz/doc/book")
    expect(sheet.getByRole("button", { name: "删除" })).toHaveClass("min-h-[44px]")
    await user.click(sheet.getByRole("button", { name: "重新解析（含强制 OCR）" }))

    const dialog = await screen.findByRole("dialog", { name: "重新解析资料" })
    const forceOcr = within(dialog).getByRole("switch", { name: /强制 OCR/ })
    expect(forceOcr).not.toBeChecked()
    await user.click(forceOcr)
    await user.click(within(dialog).getByRole("button", { name: "重新解析" }))
    await waitFor(() => expect(dialog).not.toBeInTheDocument())
    expect(api.reparseDocument).toHaveBeenLastCalledWith("book", true)

    const desktop = await moreButton(book.name, "menu")
    desktop.focus()
    await user.keyboard("{Enter}")
    await user.click(await screen.findByRole("menuitem", { name: "重新解析" }))
    const normalDialog = await screen.findByRole("dialog", { name: "重新解析资料" })
    expect(within(normalDialog).getByRole("switch")).not.toBeChecked()
    await user.click(within(normalDialog).getByRole("button", { name: "重新解析" }))
    await waitFor(() => expect(normalDialog).not.toBeInTheDocument())
    expect(api.reparseDocument.mock.calls).toEqual([["book", true], ["book", false]])

    await user.click(await moreButton(book.name, "dialog"))
    const reopenedSheet = within(await screen.findByRole("dialog", { name: book.name }))
    await user.click(reopenedSheet.getByRole("button", { name: "删除" }))
    const deleteDialog = within(await screen.findByRole("alertdialog", { name: "确认删除资料？" }))
    await user.click(deleteDialog.getByRole("button", { name: "删除" }))
    await waitFor(() => expect(api.deleteDocument).toHaveBeenCalledExactlyOnceWith("book"))
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
  })

  it("deduplicates chapters before grouping by progress and exposes all active and finished plans", async () => {
    const plan = (id: string, chapter_title: string, updated_at: string) => ({
      id, chapter_title, updated_at, document_id: book.id, status: "ready",
    })
    api.listPlans.mockResolvedValue({
      plans: [
        plan("old", "已完成的章", "2026-12-10"),
        { ...plan("done", "已完成的章", "2026-12-13"), completed: true },
        ...[1, 2, 3, 4].map((i) => plan(`active-${i}`, `第 ${i} 章`, `2026-12-0${i}`)),
        { ...plan("orphan", "已删除资料的章", "2026-12-14"), document_id: "missing" },
      ],
    })

    const user = renderLibrary()
    const heading = await screen.findByRole("heading", { name: "继续上次章节" })
    const section = within(heading.closest("section")!)
    expect(section.getByText("4 章进行中")).toBeInTheDocument()
    expect(section.queryByRole("button", { name: /第 1 章/ })).not.toBeInTheDocument()
    expect(screen.queryByText("已删除资料的章")).not.toBeInTheDocument()
    expect(section.queryByText("已完成的章")).not.toBeInTheDocument()
    await user.click(section.getByRole("button", { name: "展开其余 1 章" }))
    expect(section.getByRole("button", { name: /第 1 章/ })).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: /已学完章节/ }))
    await user.click(screen.getByRole("button", { name: /已完成的章/ }))
    expect(await screen.findByLabelText("目标地址")).toHaveTextContent("/study/chapter/done")
  })

  it("opens the public library shelf from the top tab and hides personal library sections", async () => {
    api.publicCatalog.mockResolvedValue({
      schema_version: 1,
      catalog_version: "2026.12.30",
      groups: [{ id: "official-guide", name: "官方公开资料", description: "不含真题" }],
      items: [{
        id: "math1-exam-structure", group: "official-guide", title: "考研数学（一）考试结构与知识范围",
        summary: "试卷结构与知识范围", category: "考试说明", version: "2026.12",
        file_name: "考研数学一_考试结构与知识范围.md", path: "files/math1-exam-structure.md", file_type: "md",
        size: 3679, sha256: "a".repeat(64),
        license: { id: "ZHIJIAN-FACTS", name: "事实性信息整理", attribution: "竹渐整理，不含真题。" },
        installed: null, update_available: false,
      }],
    })
    const user = renderLibrary()
    expect((await screen.findAllByRole("link", { name: /概率讲义/ })).length).toBeGreaterThan(0)

    await user.click(screen.getByRole("button", { name: "公开资料" }))
    expect(await screen.findByText("考研数学（一）考试结构与知识范围")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "公开资料" })).toHaveAttribute("aria-pressed", "true")
    expect(screen.queryByRole("button", { name: "新建资料组" })).not.toBeInTheDocument()
    expect(screen.queryByRole("link", { name: /概率讲义/ })).not.toBeInTheDocument()
    expect(screen.getByRole("searchbox", { name: "搜索资料" })).toHaveAttribute("placeholder", "搜索公开资料…")
    expect(api.publicCatalog).toHaveBeenCalledWith(false)
  })

  it("replaces pending uploads after polling and refreshes library data after cloud sync", async () => {
    vi.useFakeTimers()
    api.listJobs.mockResolvedValueOnce({
      jobs: [{ id: "job", document_id: book.id, document_name: book.name, submitted: 2, questions_per_page: 0 }],
    })
    await act(async () => { renderLibrary() })
    expect(screen.getByText("Agent 正在为「概率讲义」出题")).toBeInTheDocument()
    act(() => { addPendingUpload("新上传.pdf") })
    expect(screen.getByText("后台解析中…")).toBeInTheDocument()

    api.listDocuments.mockResolvedValue({
      documents: [book, { ...book, id: "new-upload", name: "新上传.pdf" }],
    })
    await act(async () => { await vi.advanceTimersByTimeAsync(2500) })
    expect(screen.queryByText("后台解析中…")).not.toBeInTheDocument()
    expect(screen.queryByText("Agent 正在为「概率讲义」出题")).not.toBeInTheDocument()
    expect(listPendingUploads()).toEqual([])
    expect(screen.getAllByRole("link", { name: /新上传.pdf/ })[0]).toHaveAttribute("href", "/study/workspace/new-upload")

    api.listCollections.mockResolvedValue({
      collections: [mainCollection, { id: "cloud", name: "云端分区", zone: "study" }],
    })
    api.getStats.mockResolvedValue({ document_progress: [{ document_id: "book", question_total: 12, answered_count: 5 }] })
    api.storageItems.mockResolvedValue({ items: [{ id: "book", state: "cloud_only" }] })
    await act(async () => {
      window.dispatchEvent(new CustomEvent("library-test-synced", { detail: { tables: ["documents", "kb_collections"] } }))
    })
    expect(api.usePageSync).toHaveBeenCalledWith([
      "kb_collections", "documents", "document_segments", "chapter_study_plans", "chapter_study_plan_progress",
    ])
    expect(screen.getByRole("button", { name: "云端分区" })).toBeInTheDocument()
    expect(screen.getByText(/题数 12 · 已答 5/)).toHaveClass("tabular-nums")
    expect(screen.getByText("仅云端")).toBeInTheDocument()
  })
})
