import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { Link, MemoryRouter, Route, Routes } from "react-router-dom"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { UIProvider, useUI } from "@/context/UIContext"
import { StudyGraphPage } from "./StudyGraphPage"

const mocks = vi.hoisted(() => ({ send: vi.fn(), sidebar: vi.fn() }))
vi.mock("@/components/layout/Sidebar", () => ({ Sidebar: (props: { forceCollapsed?: boolean }) => {
  mocks.sidebar(props)
  return <nav aria-label="主导航" data-collapsed={props.forceCollapsed} />
} }))
vi.mock("@/components/layout/Topbar", () => ({ Topbar: () => null }))
vi.mock("@/context/AuthContext", () => ({ useAuth: () => ({}) }))
vi.mock("@/features/dialogue/useTinaDocs", () => ({
  useTinaDocs: () => ({ docs: [
    { id: "d1", name: "线性代数", type: "pdf" },
    { id: "d2", name: "微积分", type: "pdf" },
  ], docsAreDemo: false }),
}))
vi.mock("@/features/dialogue/useTinaChat", async () => {
  const { useState } = await import("react")
  function useTinaChat() {
    const [messages, setMessages] = useState<{ id: string; role: string; text: string }[]>([])
    return {
      messages, busy: false,
      send(text: string, images: string[]) {
        mocks.send(text, images)
        setMessages([{ id: "1", role: "user", text }])
      },
      startNew: () => setMessages([]),
    }
  }
  return { useTinaChat }
})
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>()
  const getLearningPath = async (id: string) => id === "d2"
    ? { title: "微积分", status: "generated", chapters: [{ id: "c2", title: "微分", key_points: ["导数"] }] }
    : { title: "线性代数", status: "generated", chapters: [{ id: "c1", title: "矩阵", key_points: ["秩"] }] }
  return { ...actual, kbApi: { ...actual.kbApi, getLearningPath } }
})

afterEach(() => {
  vi.restoreAllMocks()
  localStorage.removeItem("zhujian.aiRailSide")
  localStorage.removeItem("zhishi.tina.graphDocId")
  localStorage.removeItem("zhishi.tina.graphMemory.d1")
  localStorage.removeItem("zhishi.tina.graphMemory.d2")
})

beforeEach(() => {
  mocks.send.mockClear()
  localStorage.removeItem("zhujian.aiRailSide")
  vi.spyOn(window, "matchMedia").mockImplementation((media) => ({
    media, matches: media.startsWith("(min-width: 768px)"), onchange: null,
    addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
  }))
})

function ContextLabel() {
  const { tinaContextLabel } = useUI()
  return <output aria-label="Tina 上下文">{tinaContextLabel ?? "无"}</output>
}

function renderGraph() {
  render(
    <MemoryRouter initialEntries={["/study/graph?doc=d1"]}>
      <UIProvider>
        <ContextLabel />
        <Link to="/study/graph?doc=d2">切换图谱链接</Link>
        <Routes>
          <Route path="/study/graph" element={<StudyGraphPage />} />
          <Route path="/companion/doc/:id" element={<div>原文</div>} />
        </Routes>
      </UIProvider>
    </MemoryRouter>,
  )
}

async function askAboutRank() {
  renderGraph()
  fireEvent.click(await screen.findByRole("button", { name: /知识点.*秩/ }))
  const inspector = screen.getByRole("region", { name: "节点详情" })
  expect(within(inspector).getByRole("link", { name: "打开原文" })).toHaveAttribute("href", "/companion/doc/d1")
  expect(mocks.send).not.toHaveBeenCalled()
  fireEvent.click(within(inspector).getByRole("button", { name: "问 Tina" }))
  const rail = screen.getByTestId("tina-companion-rail")
  await waitFor(() => expect(mocks.send).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/线性代数.*秩/), []))
  expect(within(rail).getByText("《线性代数》 · 秩")).toBeInTheDocument()
  return rail
}

it("asks about a node in the single global rail and moves the same rail to the other side", async () => {
  const rail = await askAboutRank()
  expect(rail).toHaveClass("border-l")
  expect(screen.getAllByRole("textbox", { name: "给 Tina 发消息" })).toHaveLength(1)
  fireEvent.click(within(rail).getByRole("button", { name: "切换侧栏位置" }))
  expect(screen.getByTestId("tina-companion-rail")).toBe(rail)
  expect(rail).toHaveClass("border-r", "md:order-first")
  expect(rail).not.toHaveClass("border-l")
  expect(screen.getByRole("navigation", { name: "主导航" })).toHaveAttribute("data-collapsed", "true")
  expect(localStorage.getItem("zhujian.aiRailSide")).toBe("left")
})

it("clears the previous node before starting a new Tina conversation after a graph document switch", async () => {
  const rail = within(await askAboutRank())
  const selector = screen.getByRole("combobox", { name: "选择资料" })
  fireEvent.change(selector, { target: { value: "d2" } })
  expect(screen.getByLabelText("Tina 上下文")).toHaveTextContent("无")
  expect(rail.queryByText("《线性代数》 · 秩")).toBeNull()
  expect(await screen.findByRole("button", { name: /知识点.*导数/ })).toBeInTheDocument()
  expect(selector).toHaveValue("d2")

  fireEvent.click(rail.getByRole("button", { name: "新对话" }))
  expect(rail.getByText("图谱 · 断点")).toBeInTheDocument()
  fireEvent.click(rail.getByRole("button", { name: /定位前置断点/ }))
  expect(mocks.send).toHaveBeenCalledTimes(2)
  expect(mocks.send).toHaveBeenLastCalledWith(expect.stringContaining("前置断点"), [])
  expect(mocks.send.mock.calls[1][0]).not.toMatch(/当前资料|线性代数|秩/)
})

it("clears the Tina node label when the doc query catches up with the dropdown selection", async () => {
  renderGraph()
  const selector = screen.getByRole("combobox", { name: "选择资料" })
  expect(selector).toHaveValue("d1")
  fireEvent.change(selector, { target: { value: "d2" } })
  fireEvent.click(await screen.findByRole("button", { name: /知识点.*导数/ }))
  fireEvent.click(screen.getByRole("button", { name: "问 Tina" }))
  const label = screen.getByLabelText("Tina 上下文")
  expect(label).toHaveTextContent("《微积分》 · 导数")
  expect(selector).toHaveValue("d2")

  fireEvent.click(screen.getByRole("link", { name: "切换图谱链接" }))
  expect(selector).toHaveValue("d2")
  expect(label).toHaveTextContent("无")
})

it("clears graph context on query changes and when leaving for the source document", async () => {
  await askAboutRank()
  const label = screen.getByLabelText("Tina 上下文")
  fireEvent.click(screen.getByText("切换图谱链接"))
  expect(label).toHaveTextContent("无")
  fireEvent.click(await screen.findByRole("button", { name: /知识点.*导数/ }))
  fireEvent.click(screen.getByRole("button", { name: "问 Tina" }))
  expect(label).toHaveTextContent("《微积分》 · 导数")
  fireEvent.click(screen.getByRole("link", { name: "打开原文" }))
  expect(screen.getByText("原文")).toBeInTheDocument()
  expect(label).toHaveTextContent("无")
})
