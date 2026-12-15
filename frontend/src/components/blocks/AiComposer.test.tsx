import { fireEvent, render, screen } from "@testing-library/react"
import { useState } from "react"
import { expect, it, vi } from "vitest"
import { AiComposer } from "./AiComposer"

it("keeps a one-line draft until the learner inserts a newline and ignores IME confirmation", () => {
  const send = vi.fn()
  function Draft() {
    const [value, setValue] = useState("")
    return <AiComposer value={value} onChange={setValue} onSend={send} />
  }
  render(<Draft />)
  const input = screen.getByRole("textbox", { name: "给 Tina 发消息" })
  const button = screen.getByRole("button", { name: "发送给 Tina" })
  expect(button).toBeDisabled()
  expect(input).toHaveAttribute("wrap", "off")
  expect(input.closest("div")).toHaveClass("min-h-[46px]", "rounded-capsule")
  fireEvent.change(input, { target: { value: "这里怎么化简？" } })
  fireEvent.keyDown(input, { key: "Enter", isComposing: true })
  fireEvent.keyDown(input, { key: "Enter", shiftKey: true })
  expect(send).not.toHaveBeenCalled()
  fireEvent.change(input, { target: { value: "第一行\n第二行" } })
  expect(input).toHaveAttribute("wrap", "soft")
  fireEvent.keyDown(input, { key: "Enter" })
  expect(send).toHaveBeenCalledOnce()
})
