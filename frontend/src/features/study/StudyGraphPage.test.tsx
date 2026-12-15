import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { MemoryRouter } from "react-router-dom"
import { afterEach, expect, it, vi } from "vitest"
import { UIProvider } from "@/context/UIContext"
import { StudyGraphPage } from "./StudyGraphPage"

const mocks = vi.hoisted(() => ({ send: vi.fn(), sidebar: vi.fn() }))
vi.mock("@/components/layout/Sidebar", () => ({ Sidebar: (props: { forceCollapsed?: boolean }) => {
  mocks.sidebar(props)
  return <nav aria-label="主导航" data-collapsed={props.forceCollapsed} />
} }))
vi.mock("@/components/layout/Topbar", () => ({ Topbar: () => null }))
vi.mock("@/context/AuthContext", () => ({ useAuth: () => ({}) }))
vi.mock("@/features/dialogue/useTinaDocs", () => ({
  useTinaDocs: () => ({ docs: [{ id: "d1", name: "线性代数", type: "pdf" }], docsAreDemo: false }),
}))
vi.mock("@/features/dialogue/useTinaChat", () => {
  const messages: never[] = []
  return { useTinaChat: () => ({ messages, busy: false, send: mocks.send }) }
})
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>()
  return { ...actual, kbApi: { ...actual.kbApi, getLearningPath: vi.fn().mockResolvedValue({
    title: "线性代数", status: "generated", chapters: [{ id: "c1", title: "矩阵", key_points: ["秩"] }],
  }) } }
})

afterEach(() => {
  vi.restoreAllMocks()
  localStorage.removeItem("zhujian.aiRailSide")
})

it("asks about a node in the single global rail and moves the same rail to the other side", async () => {
  localStorage.removeItem("zhujian.aiRailSide")
  vi.spyOn(window, "matchMedia").mockImplementation((media) => ({
    media, matches: media.startsWith("(min-width: 768px)"), onchange: null,
    addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
  }))
  render(<MemoryRouter initialEntries={["/study/graph?doc=d1"]}><UIProvider><StudyGraphPage /></UIProvider></MemoryRouter>)
  fireEvent.click(await screen.findByRole("button", { name: /知识点.*秩/ }))
  const inspector = screen.getByRole("region", { name: "节点详情" })
  expect(within(inspector).getByRole("link", { name: "打开原文" })).toHaveAttribute("href", "/companion/doc/d1")
  expect(mocks.send).not.toHaveBeenCalled()
  fireEvent.click(within(inspector).getByRole("button", { name: "问 Tina" }))
  const rail = screen.getByTestId("tina-companion-rail")
  await waitFor(() => expect(mocks.send).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/线性代数.*秩/), []))
  expect(within(rail).getByText("《线性代数》 · 秩")).toBeInTheDocument()
  expect(rail).toHaveClass("border-l")
  expect(screen.getAllByRole("textbox", { name: "给 Tina 发消息" })).toHaveLength(1)
  fireEvent.click(within(rail).getByRole("button", { name: "切换侧栏位置" }))
  expect(screen.getByTestId("tina-companion-rail")).toBe(rail)
  expect(rail).toHaveClass("border-r", "md:order-first")
  expect(rail).not.toHaveClass("border-l")
  expect(screen.getByRole("navigation", { name: "主导航" })).toHaveAttribute("data-collapsed", "true")
  expect(localStorage.getItem("zhujian.aiRailSide")).toBe("left")
})
