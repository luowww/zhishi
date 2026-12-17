import { fireEvent, render, screen, within } from "@testing-library/react"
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

it("moves skills into the plus-button submenu with 自主模式 first and renders a removable inline badge", () => {
  const available = [
    { plugin_id: "english_wordbook", plugin_name: "英语生词本", name: "单词讲解", description: "拆解音标词根例句" },
    { plugin_id: "english_wordbook", plugin_name: "英语生词本", name: "背单词", description: "逐词提问复习" },
  ]
  function DraftWithSkills() {
    const [value, setValue] = useState("")
    const [selectedKey, setSelectedKey] = useState<string>()
    return (
      <AiComposer
        value={value}
        onChange={setValue}
        onSend={vi.fn()}
        skills={{
          available,
          selectedKey,
          onSelect: (key) => setSelectedKey((prev) => (prev === key ? undefined : key)),
          onClear: () => setSelectedKey(undefined),
        }}
      />
    )
  }
  render(<DraftWithSkills />)

  // 下方不再渲染技能行
  expect(screen.queryByText("单词讲解")).not.toBeInTheDocument()
  expect(screen.queryByText("背单词")).not.toBeInTheDocument()

  // 点开「+」→「技能」展开二级菜单：首项自主模式，其后为插件技能
  fireEvent.click(screen.getByRole("button", { name: "选择技能" }))
  fireEvent.click(screen.getByRole("menuitem", { name: "技能" }))
  const submenu = screen.getByRole("menu", { name: "技能" })
  const items = within(submenu).getAllByRole("menuitemradio")
  expect(items.map((item) => item.textContent)).toEqual(["自主模式Tina 自动判断", "单词讲解", "背单词"])
  expect(items[0]).toHaveAttribute("aria-checked", "true")

  // 选「单词讲解」后关闭菜单并在输入框内显示紧凑标签
  fireEvent.click(items[1])
  expect(screen.queryByRole("menu", { name: "技能" })).not.toBeInTheDocument()
  expect(screen.getByRole("button", { name: "取消技能 单词讲解" })).toBeInTheDocument()

  // 点标签 × 一键恢复自主模式
  fireEvent.click(screen.getByRole("button", { name: "取消技能 单词讲解" }))
  expect(screen.queryByRole("button", { name: "取消技能 单词讲解" })).not.toBeInTheDocument()
})
