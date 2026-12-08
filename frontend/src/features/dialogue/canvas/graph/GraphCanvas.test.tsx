import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"

import { chatApi, kbApi } from "@/lib/api"
import type { LearningPathResult } from "@/types"

import { GraphCanvas } from "../GraphCanvas"
import type { AskTina, DocLite } from "../types"

// 演示模式不需要真实接口；同时用于断言「不重复发 /chat」
vi.mock("@/lib/api", () => ({
  kbApi: { getLearningPath: vi.fn() },
  chatApi: { send: vi.fn() },
}))

const DEMO_DOC: DocLite = { id: "demo-flutter", name: "Flutter 核心组件", type: "pdf" }

function renderCanvas(overrides: Partial<Parameters<typeof GraphCanvas>[0]> = {}) {
  const props = {
    docs: [DEMO_DOC],
    docsAreDemo: true,
    onAskTina: vi.fn() as unknown as AskTina,
    full: false,
    onMaximize: vi.fn(),
    onToast: vi.fn(),
    onOpenMode: vi.fn(),
    ...overrides,
  }
  return { ...render(<GraphCanvas {...props} />), props }
}

beforeEach(() => {
  // jsdom 默认 clientWidth/Height 为 0，图谱会量不到视口 → 气泡不渲染；
  // 这里给画布一个稳定的尺寸。
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get: () => 640,
  })
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get: () => 520,
  })
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe("GraphCanvas", () => {
  it("空态：没有资料时显示卡片化提示", () => {
    renderCanvas({ docs: [] })
    expect(screen.getByText("知识图谱")).toBeTruthy()
    expect(screen.getByText("还没有可选资料")).toBeTruthy()
  })

  it("演示资料：选中后渲染 主题 / 章 / 知识点 三层 SVG 节点", () => {
    const { container } = renderCanvas()
    fireEvent.click(screen.getByText("Flutter 核心组件"))

    // demo-flutter：1 个根 + 4 章 + 15 个知识点
    const nodeGroups = container.querySelectorAll('g[role="button"]')
    expect(nodeGroups).toHaveLength(20)
    expect(container.querySelector('g[aria-label^="主题"]')).toBeTruthy()
    expect(container.querySelectorAll('g[aria-label^="章节"]')).toHaveLength(4)
    expect(container.querySelectorAll('g[aria-label^="知识点"]')).toHaveLength(15)
    expect(screen.getByText("滚轮缩放 · 拖拽平移")).toBeTruthy()
  })

  it("点知识点 → 问问 Tina：优先复用 onAskTina 返回的 Promise，不重复调用 chatApi", async () => {
    const onAskTina = vi.fn(
      async () => "间隔重复：在快要忘记的时候复习，记忆会更牢。",
    ) as unknown as AskTina
    const { container } = renderCanvas({ onAskTina })

    fireEvent.click(screen.getByText("Flutter 核心组件"))
    const point = container.querySelector('g[aria-label^="知识点"]')
    expect(point).toBeTruthy()
    fireEvent.click(point!)
    fireEvent.click(screen.getByRole("button", { name: /和 Tina 一起展开/ }))

    const input = await screen.findByPlaceholderText("追问这个知识点…")
    const form = input.closest("form")
    expect(form).toBeTruthy()
    fireEvent.submit(form!)

    await waitFor(() => {
      expect(screen.getByText(/在快要忘记的时候复习/)).toBeTruthy()
    })
    expect(onAskTina).toHaveBeenCalledTimes(1)
    expect(onAskTina).toHaveBeenCalledWith(expect.stringContaining("Flutter 核心组件"))
    expect(chatApi.send).not.toHaveBeenCalled()
  })

  it("onAskTina 不返回回复时，回退 chatApi.send 并把回复显示在气泡里", async () => {
    vi.mocked(kbApi.getLearningPath).mockResolvedValue({
      document_id: DEMO_DOC.id,
      status: "generated",
      title: DEMO_DOC.name,
      chapters: [
        {
          id: "c1",
          title: "Widget 与界面",
          order: 1,
          key_points: ["StatelessWidget", "StatefulWidget"],
        },
      ],
    } satisfies LearningPathResult)
    vi.mocked(chatApi.send).mockResolvedValue({ content: "来自 /chat 的补充讲解。" })
    const { container } = renderCanvas({
      docsAreDemo: false,
      onAskTina: vi.fn() as unknown as AskTina,
    })

    fireEvent.click(screen.getByText("Flutter 核心组件"))
    await waitFor(() => {
      expect(container.querySelector('g[aria-label^="知识点"]')).toBeTruthy()
    })
    fireEvent.click(container.querySelector('g[aria-label^="知识点"]')!)
    fireEvent.click(screen.getByRole("button", { name: /和 Tina 一起展开/ }))

    const input = await screen.findByPlaceholderText("追问这个知识点…")
    fireEvent.submit(input.closest("form")!)

    await waitFor(() => {
      expect(screen.getByText("来自 /chat 的补充讲解。")).toBeTruthy()
    })
    expect(chatApi.send).toHaveBeenCalledTimes(1)
    expect(chatApi.send).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining("Flutter 核心组件"), stream: false }),
    )
  })
})
