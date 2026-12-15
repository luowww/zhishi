import { render, screen } from "@testing-library/react"
import { MemoryRouter, useLocation } from "react-router-dom"
import { expect, it, vi } from "vitest"
import { AppRoutes } from "."

vi.mock("@/context/AuthContext", () => ({
  useAuth: () => ({ checkServer: vi.fn().mockResolvedValue(true), authPhase: "authed" }),
}))
vi.mock("@/features/dialogue/DialogueFirstPage", () => ({ DialogueFirstPage: () => <h1>Tina</h1> }))
vi.mock("@/features/library/LibraryHubPage", () => ({ LibraryHubPage: () => <h1>资料</h1> }))
vi.mock("@/features/practice/PracticeHubPage", () => ({ PracticeHubPage: () => <h1>刷题</h1> }))

function CurrentLocation() {
  const { pathname, search } = useLocation()
  return <output aria-label="当前页面">{pathname}{search}</output>
}

it.each([
  ["/chat?session=s1&draft=hello&canvas=graph", "/tina?session=s1&draft=hello&canvas=graph"],
  ["/study", "/library?tab=studying"],
  ["/quiz?tab=papers", "/library?tab=papers"],
  ["/study/practice?tab=weak&tag=矩阵", "/practice?tab=weak&tag=%E7%9F%A9%E9%98%B5"],
])("redirects %s to %s", (from, to) => {
  render(<MemoryRouter initialEntries={[from]}><AppRoutes /><CurrentLocation /></MemoryRouter>)
  expect(screen.getByLabelText("当前页面")).toHaveTextContent(to)
})
