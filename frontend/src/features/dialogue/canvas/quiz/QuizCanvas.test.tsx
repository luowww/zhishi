import { fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import { QuizCanvas } from "../QuizCanvas"

function common(over: Partial<Parameters<typeof QuizCanvas>[0]> = {}) {
  return {
    docs: [],
    docsAreDemo: false,
    onAskTina: vi.fn(),
    full: false,
    onMaximize: vi.fn(),
    onToast: vi.fn(),
    onOpenMode: vi.fn(),
    ...over,
  }
}

describe("QuizCanvas", () => {
  it("默认显示旧的继续/历史刷题页，新刷题才进入创建流程", () => {
    render(<QuizCanvas {...common()} />)
    const frame = screen.getByTitle("刷题") as HTMLIFrameElement
    expect(frame.tagName).toBe("IFRAME")
    expect(frame.getAttribute("src")).toBe("/study/practice")

    fireEvent.click(screen.getByRole("button", { name: "新刷题" }))
    const creating = screen.getByTitle("刷题") as HTMLIFrameElement
    expect(creating.getAttribute("src")).toBe("/quiz")
  })
})
