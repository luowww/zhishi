import { fireEvent, render, screen, within } from "@testing-library/react"
import { MemoryRouter, useNavigate } from "react-router-dom"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { UIProvider, useUI } from "@/context/UIContext"
import { AppShell } from "./AppShell"

const chat = vi.hoisted(() => ({
  messages: [] as { id: string; role: string; text: string }[],
  send: vi.fn(),
}))
vi.mock("@/features/dialogue/useTinaChat", () => ({ useTinaChat: () => chat }))
vi.mock("./Sidebar", () => ({ Sidebar: () => null }))
vi.mock("./Topbar", () => ({ Topbar: () => null }))
vi.mock("@/features/calendar/MorningRolloverModal", () => ({ MorningRolloverModal: () => null }))

function Workspace() {
  const { setTinaOpen, setTinaContextLabel } = useUI()
  const navigate = useNavigate()
  return <AppShell>
    <button onClick={() => { setTinaContextLabel("学习排期"); setTinaOpen(true) }}>打开排期伴读</button>
    <button onClick={() => navigate("/library/doc-1")}>资料一</button>
    <button onClick={() => setTinaContextLabel("线性代数")}>设置页面标签</button>
    <button onClick={() => setTinaContextLabel("线性代数", "document")}>绑定资料</button>
    <button onClick={() => navigate("/library/doc-2")}>资料二</button>
    <button onClick={() => navigate("/notes")}>查看笔记</button>
  </AppShell>
}

function openRail() {
  render(<UIProvider><MemoryRouter initialEntries={["/calendar"]}><Workspace /></MemoryRouter></UIProvider>)
  fireEvent.click(screen.getByText("打开排期伴读"))
  return within(screen.getByTestId("tina-companion-rail"))
}

beforeEach(() => {
  chat.messages = []
  chat.send.mockReset()
  const media = window.matchMedia
  vi.stubGlobal("matchMedia", (query: string) => ({ ...media(query), matches: query === "(min-width: 768px)" }))
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it("scopes the visible badge and submitted prompts to the current path", () => {
  const rail = openRail()
  expect(rail.getByText("学习排期")).toBeInTheDocument()
  fireEvent.click(screen.getByText("查看笔记"))
  expect(rail.getByText("笔记 · 提炼")).toBeInTheDocument()
  fireEvent.click(screen.getByText("资料一"))
  fireEvent.click(screen.getByText("设置页面标签"))
  expect(rail.getByText("资料 · 伴读")).toBeInTheDocument()
  fireEvent.click(rail.getByText("梳理核心框架"))
  expect(chat.send).toHaveBeenLastCalledWith(expect.not.stringMatching(/当前资料|学习排期|线性代数/), [])
  fireEvent.click(screen.getByText("绑定资料"))
  fireEvent.click(rail.getByText("梳理核心框架"))
  expect(chat.send).toHaveBeenLastCalledWith(expect.stringContaining("当前资料：线性代数。"), [])
  fireEvent.click(screen.getByText("资料二"))
  expect(rail.queryByText("线性代数")).toBeNull()
  fireEvent.click(rail.getByText("梳理核心框架"))
  expect(chat.send).toHaveBeenLastCalledWith(expect.not.stringContaining("线性代数"), [])
})

it("keeps short empty views at the top, follows messages and clears the chat header on navigation", () => {
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(920)
  const rail = openRail()
  const scroll = rail.getByRole("heading").closest(".ios-scroll")!
  expect(scroll.scrollTop).toBe(0)
  scroll.scrollTop = 200
  fireEvent.click(screen.getByText("查看笔记"))
  expect(scroll.scrollTop).toBe(0)
  chat.messages = [{ id: "1", role: "user", text: "我的问题" }]
  fireEvent.click(screen.getByText("打开排期伴读"))
  expect(rail.getByText("学习排期")).toBeInTheDocument()
  expect(scroll.scrollTop).toBe(920)
  fireEvent.click(screen.getByText("资料一"))
  expect(rail.queryByText("学习排期")).toBeNull()
  chat.messages = []
  fireEvent.click(screen.getByText("绑定资料"))
  expect(scroll.scrollTop).toBe(0)
})

it("uses readable mobile and desktop suggestion type and solid token backgrounds", () => {
  const rail = openRail()
  const title = rail.getByText("看看本周任务量")
  expect(title).toHaveClass("text-[15.5px]", "md:text-[13.5px]")
  expect(rail.getByText("找出过满的日子和可用的空档")).toHaveClass("text-ink-soft", "text-[13px]", "md:text-[11.5px]")
  expect(title.closest("button")?.firstElementChild).toHaveClass("bg-sea-subtle")
})
