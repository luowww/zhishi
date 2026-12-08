import { render, screen } from "@testing-library/react"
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
  it("画布只内嵌旧的继续/历史刷题页，不再渲染第二套标题", () => {
    render(<QuizCanvas {...common()} />)
    const frame = screen.getByTitle("刷题") as HTMLIFrameElement
    expect(frame.tagName).toBe("IFRAME")
    expect(frame.getAttribute("src")).toBe("/study/practice")
    expect(screen.queryByRole("button", { name: "新刷题" })).toBeNull()
  })
})
