import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { MemoryRouter } from "react-router-dom"
import { expect, it, vi } from "vitest"
import { DialogueFirstPage } from "./DialogueFirstPage"

const chat = vi.hoisted(() => ({ send: vi.fn(), loadSession: vi.fn().mockResolvedValue(undefined) }))
vi.mock("@/components/layout/AppShell", () => ({ AppShell: ({ children }: { children: React.ReactNode }) => children }))
vi.mock("./useTinaChat", () => {
  const messages: never[] = []
  return { useTinaChat: () => ({ ...chat, messages, busy: false, sessionId: "old" }) }
})

it("loads the linked session and leaves the linked draft ready for the learner to send", async () => {
  render(<MemoryRouter initialEntries={["/tina?session=old&draft=哪里卡住了"]}><DialogueFirstPage /></MemoryRouter>)
  const input = screen.getByRole("textbox", { name: "给 Tina 发消息" })
  expect(input).toHaveValue("哪里卡住了")
  expect(chat.loadSession).toHaveBeenCalledExactlyOnceWith("old")
  expect(chat.send).not.toHaveBeenCalled()
  expect(screen.queryByRole("button", { name: /学习画布|知识图谱/ })).toBeNull()
  const send = screen.getByRole("button", { name: "发送给 Tina" })
  await waitFor(() => expect(send).toBeEnabled())
  fireEvent.click(send)
  expect(chat.send).toHaveBeenCalledExactlyOnceWith("哪里卡住了", [], expect.any(Object))
  expect(input).toHaveValue("")
})
