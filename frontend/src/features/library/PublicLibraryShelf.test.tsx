import { cleanup, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter } from "react-router-dom"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { PublicLibraryShelf } from "./PublicLibraryShelf"

const api = vi.hoisted(() => ({
  catalog: vi.fn(),
  install: vi.fn(),
  getJob: vi.fn(),
  deleteDocument: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock("@/lib/api", () => ({
  publicLibraryApi: { catalog: api.catalog, install: api.install },
  kbApi: { getJob: api.getJob, deleteDocument: api.deleteDocument },
}))
vi.mock("sonner", () => ({
  toast: { success: api.toastSuccess, error: api.toastError },
}))

const LICENSE = {
  id: "CC-BY-4.0",
  name: "CC BY 4.0",
  url: "https://creativecommons.org/licenses/by/4.0/",
  commercial_use: true,
  share_alike: false,
  attribution: "Understanding Linear Algebra by David Austin is licensed under CC BY 4.0.",
  modifications: "未修改",
  source_url: "https://scholarworks.gvsu.edu/books/26",
  notes: "只需署名，可商用。",
}

function makeItem(overrides: Record<string, unknown> = {}) {
  return {
    id: "textbook-ula",
    group: "textbook-cc-by",
    title: "Understanding Linear Algebra",
    subtitle: "David Austin · 517 页 · 英文",
    summary: "线性代数开放教材。",
    category: "线性代数",
    version: "2026-12",
    file_name: "线性代数_Understanding Linear Algebra.pdf",
    path: "files/ula.pdf",
    file_type: "pdf",
    size: 7_702_153,
    sha256: "b".repeat(64),
    pages: 517,
    license: LICENSE,
    installed: null,
    update_available: false,
    ...overrides,
  }
}

function makeCatalog(items: unknown[]) {
  return {
    schema_version: 1,
    catalog_version: "2026.12.30",
    groups: [
      { id: "official-guide", name: "官方公开资料", description: "不含真题与大纲原文" },
      { id: "textbook-cc-by", name: "开放教材 · CC BY 4.0", description: "仅需署名" },
    ],
    items,
    source: "remote",
    fetched_at: "2026-12-30T00:00:00Z",
  }
}

function renderShelf(query = "", onChanged = vi.fn()) {
  const user = userEvent.setup()
  render(
    <MemoryRouter>
      <PublicLibraryShelf query={query} onChanged={onChanged} />
    </MemoryRouter>,
  )
  return { user, onChanged }
}

describe("PublicLibraryShelf", () => {
  beforeEach(() => {
    vi.resetAllMocks()
    api.deleteDocument.mockResolvedValue({})
  })

  afterEach(() => {
    cleanup()
  })

  it("shows license and attribution before download, then tracks job progress into the library", async () => {
    const guide = makeItem({
      id: "math1-exam-structure",
      group: "official-guide",
      title: "考研数学（一）考试结构与知识范围",
      category: "考试说明",
      file_type: "md",
      file_name: "考研数学一_考试结构与知识范围.md",
      path: "files/math1-exam-structure.md",
      size: 3679,
      pages: null,
      license: { id: "ZHIJIAN-FACTS", name: "事实性信息整理", attribution: "竹渐整理，不含大纲原文与历年真题。" },
    })
    api.catalog
      .mockResolvedValueOnce(makeCatalog([makeItem(), guide]))
      .mockResolvedValueOnce(makeCatalog([
        makeItem({ installed: { document_id: "doc-new", version: "2026-12", status: "processing" } }),
        guide,
      ]))
    api.install.mockResolvedValue({ status: "started", job_id: "job-1" })
    api.getJob
      .mockResolvedValueOnce({ id: "job-1", status: "running", message: "正在下载… 40%", progress: 0.4 })
      .mockResolvedValueOnce({
        id: "job-1", status: "done",
        result: { document_id: "doc-new", indexing_status: "processing" },
      })

    const { user, onChanged } = renderShelf()
    expect(await screen.findByText("Understanding Linear Algebra")).toBeInTheDocument()
    expect(screen.getByRole("heading", { name: "官方公开资料" })).toBeInTheDocument()
    expect(screen.getByText("不含真题与大纲原文")).toBeInTheDocument()

    const downloadButtons = await screen.findByRole("heading", { name: "官方公开资料" }).then(
      () => screen.getAllByRole("button", { name: "下载" }),
    )
    expect(downloadButtons).toHaveLength(2)
    await user.click(downloadButtons[1])
    const dialog = await screen.findByRole("dialog", { name: "下载并加入资料库？" })
    expect(within(dialog).getByText("CC BY 4.0")).toBeInTheDocument()
    expect(within(dialog).getByText(/Understanding Linear Algebra by David Austin/)).toBeInTheDocument()
    expect(within(dialog).getByText("修改声明：未修改")).toBeInTheDocument()
    expect(within(dialog).getByRole("link", { name: "协议全文" })).toHaveAttribute(
      "href", "https://creativecommons.org/licenses/by/4.0/",
    )
    expect(within(dialog).getByRole("link", { name: "原始页面" })).toHaveAttribute(
      "href", "https://scholarworks.gvsu.edu/books/26",
    )
    expect(api.install).not.toHaveBeenCalled()

    await user.click(within(dialog).getByRole("button", { name: "同意并下载" }))
    expect(api.install).toHaveBeenCalledExactlyOnceWith("textbook-ula", false)
    expect(await screen.findByText("正在下载… 40%")).toBeInTheDocument()
    expect(screen.getByRole("progressbar", { name: "下载进度" })).toBeInTheDocument()

    await waitFor(() => expect(api.getJob).toHaveBeenCalledTimes(2), { timeout: 4000 })
    await waitFor(() => expect(onChanged).toHaveBeenCalled())
    expect(api.toastSuccess).toHaveBeenCalledWith("已加入资料库，正在后台解析")
    expect(await screen.findByRole("link", { name: "打开" })).toHaveAttribute(
      "href", "/study/workspace/doc-new",
    )
    expect(screen.getByText("已加入")).toBeInTheDocument()
  })

  it("shows installed items with an open link and removes them only after confirmation", async () => {
    const installed = makeItem({ installed: { document_id: "doc-ula", version: "2026-12", status: "completed" } })
    api.catalog
      .mockResolvedValueOnce(makeCatalog([installed]))
      .mockResolvedValueOnce(makeCatalog([makeItem()]))

    const { user, onChanged } = renderShelf()
    expect(await screen.findByRole("link", { name: "打开" })).toHaveAttribute(
      "href", "/study/workspace/doc-ula",
    )
    expect(screen.queryByRole("button", { name: "下载" })).not.toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "从资料库移除：Understanding Linear Algebra" }))
    const alert = await screen.findByRole("alertdialog", { name: "从资料库移除？" })
    expect(api.deleteDocument).not.toHaveBeenCalled()
    await user.click(within(alert).getByRole("button", { name: "移除" }))

    expect(api.deleteDocument).toHaveBeenCalledExactlyOnceWith("doc-ula")
    await waitFor(() => expect(api.toastSuccess).toHaveBeenCalledWith("已从资料库移除，可随时重新下载"))
    expect(await screen.findByRole("button", { name: "下载" })).toBeInTheDocument()
    expect(onChanged).toHaveBeenCalled()
  })

  it("asks to update when the catalog version is newer than the installed one", async () => {
    const stale = makeItem({
      version: "2027-01",
      installed: { document_id: "doc-old", version: "2026-12", status: "completed" },
      update_available: true,
    })
    api.catalog.mockResolvedValue(makeCatalog([stale]))
    api.install.mockResolvedValue({ status: "already_installed", document_id: "doc-old" })

    const { user } = renderShelf()
    expect(await screen.findByText("有更新")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "更新" }))

    const dialog = await screen.findByRole("dialog", { name: "更新公开资料？" })
    expect(within(dialog).getByText(/你的笔记、刷题记录与学习计划会保留/)).toBeInTheDocument()
    await user.click(within(dialog).getByRole("button", { name: "同意并更新" }))
    expect(api.install).toHaveBeenCalledExactlyOnceWith("textbook-ula", true)
    await waitFor(() => expect(api.toastSuccess).toHaveBeenCalledWith("该资料已在资料库中"))
  })

  it("surfaces a checksum failure without adding the item", async () => {
    api.catalog.mockResolvedValue(makeCatalog([makeItem()]))
    api.install.mockResolvedValue({ status: "started", job_id: "job-bad" })
    api.getJob.mockResolvedValue({
      id: "job-bad", status: "failed",
      error: "AppError: 文件校验失败（SHA-256 不一致），已取消安装",
    })

    const { user, onChanged } = renderShelf()
    await user.click(await screen.findByRole("button", { name: "下载" }))
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "同意并下载" }))

    expect(await screen.findByRole("alert")).toHaveTextContent("文件校验失败（SHA-256 不一致），已取消安装")
    expect(screen.getByRole("alert").textContent).not.toContain("AppError")
    expect(api.toastError).toHaveBeenCalledWith("文件校验失败（SHA-256 不一致），已取消安装")
    expect(onChanged).toHaveBeenCalled()
    expect(screen.getByRole("button", { name: "下载" })).toBeInTheDocument()
  })

  it("filters items by the shared search query", async () => {
    api.catalog.mockResolvedValue(makeCatalog([
      makeItem(),
      makeItem({
        id: "math1-original-samples", group: "official-guide", title: "原创样题 14 道",
        category: "原创样题", summary: "高数样题", subtitle: "含解析",
      }),
    ]))
    renderShelf("线性代数")
    expect(await screen.findByText("Understanding Linear Algebra")).toBeInTheDocument()
    expect(screen.queryByText("原创样题 14 道")).not.toBeInTheDocument()
    cleanup()
    renderShelf("没有这个资料")
    expect(await screen.findByText("没有找到匹配的公开资料")).toBeInTheDocument()
  })
})
