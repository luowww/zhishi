import { render, screen, waitFor } from "@testing-library/react"
import { MemoryRouter } from "react-router-dom"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>()
  return {
    ...actual,
    pluginUiApi: { ...actual.pluginUiApi, getSlot: vi.fn() },
  }
})

import { pluginUiApi, type PluginSlotGroup } from "@/lib/api"
import { PluginSlot } from "./PluginSlot"

function renderSlot(groups: PluginSlotGroup[]) {
  vi.mocked(pluginUiApi.getSlot).mockResolvedValue({ slot: "quiz.question.detail", items: groups })
  return render(
    <MemoryRouter>
      <PluginSlot slot="quiz.question.detail" />
    </MemoryRouter>,
  )
}

afterEach(() => {
  vi.clearAllMocks()
})

describe("PluginSlot", () => {
  it("渲染插件数据：内部链接走 router、http(s) 外链新窗口打开", async () => {
    renderSlot([
      {
        plugin_id: "page-demo",
        plugin_name: "演示插件",
        items: [
          {
            id: "word-tip",
            title: "生词提示",
            text: "abandon：放弃",
            links: [
              { label: "去题库", href: "/quiz" },
              { label: "官网", href: "https://example.com/word" },
            ],
          },
        ],
      },
    ])

    await waitFor(() => expect(screen.getByText("生词提示")).toBeInTheDocument())
    expect(screen.getByText("演示插件")).toBeInTheDocument()
    expect(screen.getByText("abandon：放弃")).toBeInTheDocument()
    expect(screen.getByRole("link", { name: "去题库" })).toHaveAttribute("href", "/quiz")
    const external = screen.getByRole("link", { name: "官网" })
    expect(external).toHaveAttribute("href", "https://example.com/word")
    expect(external).toHaveAttribute("target", "_blank")
  })

  it("危险协议只渲染纯文本，不给可点击链接（P2-5）", async () => {
    renderSlot([
      {
        plugin_id: "evil",
        plugin_name: "坏插件",
        items: [
          {
            id: "danger",
            title: "危险链接",
            links: [
              { label: "脚本", href: "javascript:alert(1)" },
              { label: "数据", href: "data:text/html,<script>x</script>" },
              { label: "反斜杠", href: "/\\evil.com" },
              { label: "协议相对", href: "//evil.example.com/x" },
            ],
          },
        ],
      },
    ])

    await waitFor(() => expect(screen.getByText("危险链接")).toBeInTheDocument())
    for (const label of ["脚本", "数据", "反斜杠", "协议相对"]) {
      const el = screen.getByText(label)
      expect(el.closest("a")).toBeNull()
    }
    expect(screen.queryByRole("link", { name: "脚本" })).toBeNull()
  })

  it("没有数据时不渲染任何东西（不占位）", async () => {
    const { container } = renderSlot([])
    await waitFor(() => expect(pluginUiApi.getSlot).toHaveBeenCalled())
    expect(container.firstChild).toBeNull()
  })
})
