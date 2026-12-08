import { render } from "@testing-library/react"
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
  it("刷题画布使用原生 landing/wizard/run 流程，不再内嵌整页 iframe", () => {
    const { container } = render(<QuizCanvas {...common()} />)
    expect(container.querySelector("iframe")).toBeNull()
  })
})
