import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter } from "react-router-dom"
import { describe, expect, it, vi } from "vitest"

import { NotesPage } from "./NotesPage"

vi.mock("@/components/layout/AppShell", () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

vi.mock("@/hooks/usePageSync", () => ({
  usePageSync: () => {},
  onPageSynced: () => () => {},
}))

vi.mock("@/lib/api", () => ({
  notesApi: {
    list: () => Promise.resolve({ notes: [] }),
    listFolders: () => Promise.resolve({ folders: [] }),
  },
}))

describe("NotesPage · 笔记与 tip 切换稳定性与统一胶囊", () => {
  it("采用独立左置全胶囊分段切换器，切换笔记/tip 时不卸载 tablist 且标题保持稳定", async () => {
    const user = userEvent.setup()
    render(
      <MemoryRouter initialEntries={["/notes"]}>
        <NotesPage />
      </MemoryRouter>,
    )

    const tablist = await screen.findByRole("tablist")
    expect(tablist.className).toContain("rounded-full")

    const notesTab = screen.getByRole("tab", { name: "笔记 0" })
    const tipsTab = screen.getByRole("tab", { name: "阅读摘录 0" })
    expect(notesTab).toHaveAttribute("aria-selected", "true")
    expect(notesTab.className).toContain("rounded-full")
    expect(notesTab.className).toContain("bg-surface")
    expect(screen.getByRole("button", { name: /新建笔记/ })).toBeInTheDocument()

    await user.click(tipsTab)

    expect(screen.getByRole("tablist")).toBe(tablist)
    expect(screen.getByRole("tab", { name: "阅读摘录 0" })).toHaveAttribute("aria-selected", "true")
    expect(screen.getByRole("heading", { name: "笔记" })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /新建笔记/ })).toBeNull()
  })
})
